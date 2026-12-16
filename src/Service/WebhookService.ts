import { randomUUID } from "crypto";
import db from "../dbConfig/db";
import { AsaasPayment, paymentGateway, PaymentGateway } from "../Integration/Asaas";
import { Invoice } from "../Model/Invoice";
import { nowBillingDateTime } from "../Utils/BillingDates";
import { AttemptResult, InvoiceCancelReason, InvoiceOrigin, InvoiceStatus } from "../Utils/InvoiceStatus";
import { BillingEngine, billingEngine } from "./BillingEngine";
import { invalidateSubscriptionCache, reinstate, suspend } from "./SubscriptionService";

/**
 * Webhook do Asaas (card 09). Com a cobrança própria, o resultado normal chega na resposta da cobrança;
 * o webhook cuida do que só chega depois: análise de risco, resposta perdida (timeout), CONFIRMED → RECEIVED,
 * estornos feitos no painel e chargeback.
 *
 * Todo evento é gravado (billing_event) ANTES de processar; o `id` do evento garante a idempotência
 * (o Asaas entrega "pelo menos uma vez"). Erro no processamento fica em `billing_event.error` e o
 * agendador (card 10) reprocessa: o Asaas sempre recebe 200 para não travar a fila.
 */

export type WebhookBody = { id?: unknown; event?: unknown; payment?: Partial<AsaasPayment> & Record<string, unknown> };

export type ReceiveResult =
  | { status: "INVALID" }
  | { status: "DUPLICATE"; eventid: string }
  | { status: "PROCESSED"; eventid: string; outcome: string }
  | { status: "FAILED"; eventid: string; error: string };

const APPROVAL_EVENTS = new Set(["PAYMENT_CONFIRMED", "PAYMENT_RECEIVED", "PAYMENT_APPROVED_BY_RISK_ANALYSIS"]);
const REFUSAL_EVENTS = new Set(["PAYMENT_REPROVED_BY_RISK_ANALYSIS", "PAYMENT_CREDIT_CARD_CAPTURE_REFUSED"]);
const REFUND_EVENTS = new Set(["PAYMENT_REFUNDED", "PAYMENT_PARTIALLY_REFUNDED"]);
const CHARGEBACK_EVENTS = new Set(["PAYMENT_CHARGEBACK_REQUESTED", "PAYMENT_CHARGEBACK_DISPUTE", "PAYMENT_AWAITING_CHARGEBACK_REVERSAL"]);
/** Tempo máximo esperando uma cobrança da mesma fatura terminar (o Asaas espera resposta rápida). */
const LOCK_WAIT_SECONDS = 5;

/** Remove o token do cartão de qualquer payload antes de gravar. */
function sanitize(payload: unknown): unknown {
  return JSON.parse(JSON.stringify(payload ?? null, (key, value) => (key === "creditCardToken" ? undefined : value)));
}

const money = (n: number) => Math.round(n * 100) / 100;

export class WebhookService {
  constructor(
    private readonly gateway: PaymentGateway = paymentGateway,
    private readonly engine: BillingEngine = billingEngine
  ) {}

  /** Grava o evento (idempotente pelo id do Asaas) e processa. Nunca lança por erro de processamento. */
  async receive(body: WebhookBody): Promise<ReceiveResult> {
    if (typeof body?.id !== "string" || !body.id || typeof body.event !== "string" || !body.event) {
      return { status: "INVALID" };
    }

    const eventid = randomUUID().slice(0, 30);
    try {
      await db.query(
        `INSERT INTO billing_event (eventid, asaas_event_id, event, payload) VALUES (?, ?, ?, ?)`,
        [eventid, body.id.slice(0, 80), body.event.slice(0, 60), JSON.stringify(sanitize(body))]
      );
    } catch (err: any) {
      if (err?.code !== "ER_DUP_ENTRY") throw err;
      const rows: any = await db.query(`SELECT eventid, processed_at FROM billing_event WHERE asaas_event_id = ?`, [body.id.slice(0, 80)]);
      if (rows[0].processed_at) return { status: "DUPLICATE", eventid: rows[0].eventid };
      return this.process(rows[0].eventid); // entregue de novo antes de ser processado: tenta agora
    }
    return this.process(eventid);
  }

  /** Processa um evento gravado. Usado também pelo agendador (card 10) para reprocessar os que falharam. */
  async process(eventid: string): Promise<ReceiveResult> {
    const rows: any = await db.query(`SELECT event, payload, processed_at FROM billing_event WHERE eventid = ?`, [eventid]);
    if (rows.length === 0) throw new Error(`Evento ${eventid} não encontrado`);
    if (rows[0].processed_at) return { status: "DUPLICATE", eventid };
    await db.query(`UPDATE billing_event SET process_attempts = process_attempts + 1 WHERE eventid = ?`, [eventid]);

    try {
      const outcome = await this.apply(rows[0].event, rows[0].payload?.payment ?? null);
      await db.query(`UPDATE billing_event SET processed_at = ?, error = NULL WHERE eventid = ?`, [nowBillingDateTime(), eventid]);
      return { status: "PROCESSED", eventid, outcome };
    } catch (err: any) {
      const error = String(err?.message ?? err).slice(0, 1000);
      await db.query(`UPDATE billing_event SET error = ? WHERE eventid = ?`, [error, eventid]).catch(() => undefined);
      return { status: "FAILED", eventid, error };
    }
  }

  /* ----------------------------------------------------------------------- */

  private async apply(event: string, payment: AsaasPayment | null): Promise<string> {
    const relevant = APPROVAL_EVENTS.has(event) || REFUSAL_EVENTS.has(event) || REFUND_EVENTS.has(event)
      || CHARGEBACK_EVENTS.has(event) || event === "PAYMENT_DELETED";
    if (!relevant) return "IGNORED_EVENT";
    if (!payment?.id) return "NO_PAYMENT";

    const target = await this.correlate(payment);
    if (!target) return "UNKNOWN_PAYMENT"; // cobrança que não é de uma remessa (ex.: criada à mão no painel)

    // Estorno: o total estornado vem da cobrança atualizada (lista `refunds`), consultada antes do lock.
    const fresh = REFUND_EVENTS.has(event) ? await this.gateway.getPayment(payment.id) : payment;

    const locked = await db.withLock(`charge:${target.paymentid}`, LOCK_WAIT_SECONDS, () => this.applyLocked(event, fresh, target));
    if (!locked.acquired) throw new Error("LOCKED: cobrança desta fatura em andamento; reprocessar depois");
    return locked.result;
  }

  private async applyLocked(event: string, payment: AsaasPayment, target: { paymentid: string; attemptid: string | null }): Promise<string> {
    const invoice = await this.loadInvoice(target.paymentid);

    if (APPROVAL_EVENTS.has(event)) {
      if (invoice.getStatus() === InvoiceStatus.CANCELED && invoice.getCancelReason() === InvoiceCancelReason.CHARGEBACK) {
        return this.chargebackReversed(invoice, payment);
      }
      return target.attemptid ? this.engine.settleAttempt(target.attemptid, AttemptResult.APPROVED, payment) : "NO_ATTEMPT";
    }
    if (REFUSAL_EVENTS.has(event) || event === "PAYMENT_DELETED") {
      // PAYMENT_DELETED só importa para uma remessa ainda sem resposta (análise reprovada remove a cobrança).
      return target.attemptid ? this.engine.settleAttempt(target.attemptid, AttemptResult.REFUSED, payment) : "NO_ATTEMPT";
    }
    if (REFUND_EVENTS.has(event)) return this.refunded(invoice, payment, event === "PAYMENT_REFUNDED");
    return this.chargeback(invoice, payment);
  }

  /** Estorno: grava o total estornado. Integral cancela a fatura e suspende se ela é a do período vigente. */
  private async refunded(invoice: Invoice, payment: AsaasPayment, full: boolean): Promise<string> {
    const paid = Number(invoice.getPaidValue() ?? invoice.getValue());
    const refunds = Array.isArray(payment.refunds) ? (payment.refunds as any[]) : [];
    let total = money(refunds.filter((r) => r?.status === "DONE").reduce((sum, r) => sum + Number(r.value || 0), 0));
    if (full && total === 0) total = paid;
    total = Math.min(total, paid);

    const status = invoice.getStatus();
    // Cancelada por estorno/chargeback: só atualiza os valores (ex.: chargeback perdido vira REFUNDED).
    const reason = invoice.getCancelReason();
    const canceledByMoneyBack = status === InvoiceStatus.CANCELED && (reason === InvoiceCancelReason.REFUND || reason === InvoiceCancelReason.CHARGEBACK);
    if (status !== InvoiceStatus.PAID && !canceledByMoneyBack) return "IGNORED";

    const now = nowBillingDateTime();
    let outcome = full ? "REFUND_REGISTERED" : "PARTIAL_REFUND";
    await db.transaction(async (tx) => {
      await tx.query(
        `UPDATE subscription_payment SET refunded_value = GREATEST(refunded_value, ?), asaas_status = ? WHERE paymentid = ?`,
        [total, String(payment.status), invoice.getPaymentId()]
      );
      if (full && status === InvoiceStatus.PAID) {
        await tx.query(
          `UPDATE subscription_payment SET status = 'CANCELED', cancel_reason = ?, canceled_at = ?, next_attempt_at = NULL WHERE paymentid = ?`,
          [InvoiceCancelReason.REFUND, now, invoice.getPaymentId()]
        );
        outcome = (await this.suspendIfCurrent(tx, invoice, now)) ? "REFUNDED_SUSPENDED" : "REFUNDED";
      }
    });
    invalidateSubscriptionCache(await this.barbershopOf(invoice));
    return outcome;
  }

  /** Chargeback: fatura paga vira CANCELED (CHARGEBACK) e suspende se ela é a do período vigente. */
  private async chargeback(invoice: Invoice, payment: AsaasPayment): Promise<string> {
    const now = nowBillingDateTime();
    if (invoice.getStatus() !== InvoiceStatus.PAID) {
      await db.query(`UPDATE subscription_payment SET asaas_status = ? WHERE paymentid = ? AND status = 'CANCELED'`, [String(payment.status), invoice.getPaymentId()]);
      return "STATUS_UPDATED";
    }
    let suspended = false;
    await db.transaction(async (tx) => {
      await tx.query(
        `UPDATE subscription_payment SET status = 'CANCELED', cancel_reason = ?, canceled_at = ?, asaas_status = ?, next_attempt_at = NULL WHERE paymentid = ?`,
        [InvoiceCancelReason.CHARGEBACK, now, String(payment.status), invoice.getPaymentId()]
      );
      suspended = await this.suspendIfCurrent(tx, invoice, now);
    });
    invalidateSubscriptionCache(await this.barbershopOf(invoice));
    return suspended ? "CHARGEBACK_SUSPENDED" : "CHARGEBACK";
  }

  /**
   * Chargeback ganho (decisão do usuário, 13/12/2026): a cobrança voltou a confirmada. A fatura volta a PAID
   * e a assinatura suspensa por ela é reativada até o fim do período da fatura (se ainda não acabou).
   */
  private async chargebackReversed(invoice: Invoice, payment: AsaasPayment): Promise<string> {
    const now = nowBillingDateTime();
    await db.transaction(async (tx) => {
      await tx.query(
        `UPDATE subscription_payment SET status = 'PAID', cancel_reason = NULL, canceled_at = NULL, asaas_status = ? WHERE paymentid = ?`,
        [String(payment.status), invoice.getPaymentId()]
      );
      await reinstate(tx, invoice.getSubscriptionId(), invoice, now);
    });
    invalidateSubscriptionCache(await this.barbershopOf(invoice));
    return "CHARGEBACK_REVERSED";
  }

  /** Suspende só quando a fatura é a que cobre o período vigente (decisão do usuário, 13/12/2026). true se suspendeu. */
  private async suspendIfCurrent(tx: { query: (sql: string, params?: any[]) => Promise<any> }, invoice: Invoice, now: string): Promise<boolean> {
    // A fatura de upgrade (card 13) não cobre o período: estorno ou chargeback dela não suspende (o período foi pago).
    if (invoice.getOrigin() === InvoiceOrigin.UPGRADE) return false;
    const rows: any = await tx.query(`SELECT current_period_end FROM subscription WHERE subscriptionid = ?`, [invoice.getSubscriptionId()]);
    if (rows[0]?.current_period_end !== invoice.getPeriodEnd()) return false;
    return suspend(tx, invoice.getSubscriptionId(), now);
  }

  /* ------------------------------- Leituras -------------------------------- */

  /** Cobrança → remessa (externalReference = attemptid) → fatura. Sem referência, tenta pelo id da cobrança. */
  private async correlate(payment: AsaasPayment): Promise<{ paymentid: string; attemptid: string | null } | null> {
    if (payment.externalReference) {
      const rows: any = await db.query(`SELECT attemptid, paymentid FROM billing_attempt WHERE attemptid = ?`, [payment.externalReference]);
      if (rows.length > 0) return { paymentid: rows[0].paymentid, attemptid: rows[0].attemptid };
    }
    const byAttempt: any = await db.query(`SELECT attemptid, paymentid FROM billing_attempt WHERE asaas_payment_id = ?`, [payment.id]);
    if (byAttempt.length > 0) return { paymentid: byAttempt[0].paymentid, attemptid: byAttempt[0].attemptid };
    const byInvoice: any = await db.query(`SELECT paymentid FROM subscription_payment WHERE asaas_payment_id = ?`, [payment.id]);
    if (byInvoice.length > 0) return { paymentid: byInvoice[0].paymentid, attemptid: null };
    return null;
  }

  private async loadInvoice(paymentid: string): Promise<Invoice> {
    const rows: any = await db.query(`SELECT * FROM subscription_payment WHERE paymentid = ?`, [paymentid]);
    return new Invoice(rows[0]);
  }

  private async barbershopOf(invoice: Invoice): Promise<string> {
    const rows: any = await db.query(`SELECT barbershopid FROM subscription WHERE subscriptionid = ?`, [invoice.getSubscriptionId()]);
    return rows[0]?.barbershopid;
  }
}

export const webhookService = new WebhookService();
