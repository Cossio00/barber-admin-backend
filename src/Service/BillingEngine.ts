import { randomUUID } from "crypto";
import db, { TransactionClient } from "../dbConfig/db";
import { AsaasError, AsaasPayment, paymentGateway, PaymentGateway } from "../Integration/Asaas";
import { BillingAttempt } from "../Model/BillingAttempt";
import { Invoice } from "../Model/Invoice";
import { PaymentCard } from "../Model/PaymentCard";
import { billingDate, nowBillingDateTime } from "../Utils/BillingDates";
import {
  AttemptOriginType, AttemptResult, AttemptResultType, canTransition, InvoiceCancelReason, InvoiceOrigin, InvoiceStatus,
  mapAsaasPaymentStatus,
} from "../Utils/InvoiceStatus";
import { BillingError } from "./BillingError";
import { activate, invalidateSubscriptionCache, markPastDue } from "./SubscriptionService";

/**
 * Motor de cobrança: o ÚNICO lugar que cobra uma fatura.
 *
 * Cada chamada ao meio de pagamento é uma remessa (billing_attempt), gravada ANTES da chamada e fechada
 * depois, junto com o efeito na fatura e na assinatura, numa única transação. Se o processo cair entre a
 * cobrança e o registro, a remessa fica PROCESSING e a reconciliação recupera pelo externalReference
 * (o attemptid), sem cobrar de novo.
 *
 * Regras de segurança contra cobrança em dobro:
 * 1. lock por fatura (`charge:<paymentid>`);
 * 2. nenhuma cobrança nova enquanto houver remessa sem resposta definitiva (reconcilia antes);
 * 3. o banco aceita no máximo uma fatura paga por período.
 */

export type ChargeOutcome = {
  result: AttemptResultType;
  attemptid: string;
  attemptNumber: number;
  /** Mensagem para o usuário (recusa, análise, erro). null quando aprovada. */
  message: string | null;
  invoiceStatus: string;
};

export type ChargeOptions = {
  /** IP de quem está na tela (checkout). Sem ele, usa o IP do embarque do cartão (cobranças automáticas). */
  remoteIp?: string | null;
};

type InvoiceContext = { invoice: Invoice; subscriptionid: string; barbershopid: string; customerId: string | null };

const DEFAULT_REFUSAL_MESSAGE = "Pagamento não autorizado. Verifique os dados do cartão ou use outro cartão.";
const PENDING_MESSAGE = "Pagamento em análise. Você receberá a confirmação por e-mail: confira seu e-mail.";
const ERROR_MESSAGE = "Não foi possível processar o pagamento agora. Tente novamente em instantes.";
const PAID_STATUSES = new Set(["CONFIRMED", "RECEIVED", "RECEIVED_IN_CASH"]);

/** Remove o token do cartão de qualquer payload antes de gravar. */
function sanitize(payload: unknown): unknown {
  return JSON.parse(JSON.stringify(payload ?? null, (key, value) => (key === "creditCardToken" ? undefined : value)));
}

const CARD_TOKEN_VALUE = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;

/**
 * Mensagem do Asaas para a remessa e a tela, sem nada que pareça número de cartão ou documento.
 * Token não reconhecido vira a recusa padrão: o texto do Asaas traz o próprio token e não ajuda o dono.
 */
function asaasMessage(err: AsaasError, fallback: string): string {
  const description = err.errors[0]?.description || fallback;
  if (/creditCardToken/i.test(description)) return fallback;
  return description.replace(/\d[\d .\-/]{9,}\d/g, "***").slice(0, 255);
}

/** Retorno de erro do Asaas para o suporte: mantém o código e o texto, sem o valor do token. */
function failurePayload(err: AsaasError): unknown {
  const errors = err.errors.map((e) => ({ ...e, description: e.description.replace(CARD_TOKEN_VALUE, "***") }));
  return { errors, kind: err.kind };
}

const nowWithMs = () => `${nowBillingDateTime()}.${String(Date.now() % 1000).padStart(3, "0")}`;

export class BillingEngine {
  constructor(private readonly gateway: PaymentGateway = paymentGateway) {}

  /** Cobra a fatura em aberto no cartão ativo da barbearia. Gera exatamente uma remessa. */
  async charge(paymentid: string, origin: AttemptOriginType, options: ChargeOptions = {}): Promise<ChargeOutcome> {
    if (!this.gateway.isConfigured()) {
      throw new BillingError(503, "PAYMENT_NOT_CONFIGURED", "Integração de pagamento não configurada.");
    }
    const locked = await db.withLock(`charge:${paymentid}`, 0, () => this.chargeLocked(paymentid, origin, options));
    if (!locked.acquired) {
      throw new BillingError(409, "CHARGE_IN_PROGRESS", "Já existe uma cobrança desta fatura em andamento.");
    }
    return locked.result;
  }

  /**
   * Resolve uma remessa sem resposta definitiva (PROCESSING, TIMEOUT, PENDING_ANALYSIS) consultando o Asaas.
   * Devolve o resultado final, ou o mesmo resultado se ainda não houver resposta.
   */
  async reconcile(attemptid: string): Promise<AttemptResultType> {
    const attempt = await this.loadAttempt(attemptid);
    if (!attempt) throw new Error(`Remessa ${attemptid} não encontrada`);
    const locked = await db.withLock(`charge:${attempt.getPaymentId()}`, 10, () => this.reconcileLocked(attemptid));
    if (!locked.acquired) {
      throw new BillingError(409, "CHARGE_IN_PROGRESS", "Já existe uma cobrança desta fatura em andamento.");
    }
    return locked.result;
  }

  /**
   * Resultado de uma remessa informado pelo meio de pagamento fora da chamada síncrona (webhook).
   * QUEM CHAMA precisa estar com o lock `charge:<paymentid>` da fatura (como faz o WebhookService).
   *
   * - remessa sem resposta definitiva → fecha com o resultado e aplica o efeito (igual à cobrança síncrona);
   * - remessa REFUSED/ERROR e o Asaas diz que foi paga → o dinheiro existe: corrige para APPROVED e aplica;
   * - remessa já APPROVED e pagamento de novo (ex.: CONFIRMED → RECEIVED) → só atualiza o status bruto e o líquido;
   * - qualquer outro caso (recusa chegando depois da aprovação) → nada muda.
   * Devolve o que foi feito, para o log.
   */
  async settleAttempt(attemptid: string, result: "APPROVED" | "REFUSED", payment: AsaasPayment): Promise<string> {
    const attempt = await this.loadAttempt(attemptid);
    if (!attempt) return "UNKNOWN_ATTEMPT";
    const ctx = await this.loadInvoice(attempt.getPaymentId());
    const current = attempt.getResult();

    if (current === AttemptResult.APPROVED) {
      if (result !== AttemptResult.APPROVED || ctx.invoice.getStatus() !== InvoiceStatus.PAID) return "IGNORED";
      await db.query(
        `UPDATE subscription_payment SET asaas_status = ?, net_value = COALESCE(?, net_value) WHERE paymentid = ?`,
        [String(payment.status), payment.netValue ?? null, ctx.invoice.getPaymentId()]
      );
      return "STATUS_UPDATED";
    }

    const unresolved = attempt.isUnresolved();
    const lateApproval = !unresolved && result === AttemptResult.APPROVED; // REFUSED/ERROR, mas o Asaas cobrou
    if (!unresolved && !lateApproval) return "IGNORED";

    await db.transaction(async (tx) => {
      const fields: Record<string, unknown> = {
        result,
        asaas_payment_id: payment.id ?? attempt.getAsaasPaymentId(),
        error_code: result === AttemptResult.REFUSED ? "RISK_ANALYSIS_REPROVED" : null,
        error_message: result === AttemptResult.REFUSED ? DEFAULT_REFUSAL_MESSAGE : null,
        resolved_by: "WEBHOOK",
        response_payload: sanitize(payment),
        responded_at: nowWithMs(),
      };
      fields.response_payload = JSON.stringify(fields.response_payload);
      const cols = Object.keys(fields);
      const guard = unresolved ? `result IN ('PROCESSING', 'PENDING_ANALYSIS', 'TIMEOUT')` : `result IN ('REFUSED', 'ERROR')`;
      const updated: any = await tx.query(
        `UPDATE billing_attempt SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE attemptid = ? AND ${guard}`,
        [...Object.values(fields), attemptid]
      );
      if (updated.affectedRows !== 1) throw new Error(`Remessa ${attemptid} mudou durante o processamento`);
      await this.applyResult(tx, ctx, result, payment);
    });
    invalidateSubscriptionCache(ctx.barbershopid);
    return lateApproval ? "LATE_APPROVAL" : result;
  }

  /* ----------------------------------------------------------------------- */

  private async chargeLocked(paymentid: string, origin: AttemptOriginType, options: ChargeOptions): Promise<ChargeOutcome> {
    let ctx = await this.loadInvoice(paymentid);
    try {
      if (!ctx.invoice.isOpen()) {
        throw new BillingError(409, "INVOICE_NOT_OPEN", "Esta fatura não está em aberto.");
      }
      // Antes de cobrar, resolve remessas pendentes: a anterior pode ter sido cobrada sem a gente saber.
      for (const pending of await this.unresolvedAttempts(paymentid)) {
        await this.reconcileLocked(pending.getAttemptId());
      }
      ctx = await this.loadInvoice(paymentid);
      if (ctx.invoice.getStatus() === InvoiceStatus.PAID) {
        // A remessa pendente tinha sido cobrada: a reconciliação já registrou o pagamento.
        const approved = (await this.attemptsOf(paymentid)).find((a) => a.getResult() === AttemptResult.APPROVED);
        if (approved) return this.outcome(approved, null, ctx.invoice.getStatus());
      }
      if (!ctx.invoice.isOpen()) {
        throw new BillingError(409, "INVOICE_NOT_OPEN", "Esta fatura não está em aberto.");
      }
      if ((await this.unresolvedAttempts(paymentid)).length > 0) {
        throw new BillingError(409, "CHARGE_PENDING", "Há um pagamento desta fatura aguardando confirmação.");
      }

      const card = await this.activeCard(ctx.barbershopid);
      if (!card || !card.getAsaasCardToken()) {
        throw new BillingError(409, "NO_ACTIVE_CARD", "Cadastre os dados de pagamento para continuar.");
      }
      if (!ctx.customerId) {
        throw new BillingError(409, "NO_PAYMENT_CUSTOMER", "Cadastre os dados de pagamento para continuar.");
      }

      const request = {
        customer: ctx.customerId,
        value: ctx.invoice.getValue(),
        dueDate: billingDate(),
        description: describe(ctx.invoice),
        externalReference: "",
        remoteIp: options.remoteIp || card.getRemoteIp(),
      };
      const attempt = await this.openAttempt(ctx.invoice, origin, card, request);
      request.externalReference = attempt.getAttemptId();

      const startedAt = Date.now();
      let payment: AsaasPayment | null = null;
      let failure: AsaasError | null = null;
      try {
        payment = await this.gateway.createCardPayment({
          ...request,
          creditCardToken: card.getAsaasCardToken()!,
        });
      } catch (err) {
        if (!(err instanceof AsaasError)) throw err;
        failure = err;
      }

      const closed = await this.closeAttempt(attempt, ctx, payment, failure, Date.now() - startedAt);
      return closed;
    } finally {
      invalidateSubscriptionCache(ctx.barbershopid);
    }
  }

  private async reconcileLocked(attemptid: string): Promise<AttemptResultType> {
    const attempt = (await this.loadAttempt(attemptid))!;
    if (!attempt.isUnresolved()) return attempt.getResult();
    const ctx = await this.loadInvoice(attempt.getPaymentId());

    let payment: AsaasPayment | null;
    try {
      if (attempt.getAsaasPaymentId()) {
        payment = await this.gateway.getPayment(attempt.getAsaasPaymentId()!).catch((err) => {
          if (err instanceof AsaasError && err.status === 404) return null;
          throw err;
        });
      } else {
        payment = (await this.gateway.findPaymentsByExternalReference(attemptid))[0] ?? null;
      }
    } catch (err) {
      if (err instanceof AsaasError) return attempt.getResult(); // sem resposta: tenta de novo depois
      throw err;
    }

    const status = payment && !payment.deleted ? String(payment.status) : null;
    let result: AttemptResultType;
    if (status && PAID_STATUSES.has(status)) result = AttemptResult.APPROVED;
    else if (status === "AWAITING_RISK_ANALYSIS" || status === "PENDING") result = AttemptResult.PENDING_ANALYSIS;
    else if (attempt.getResult() === AttemptResult.PENDING_ANALYSIS) result = AttemptResult.REFUSED; // reprovada na análise
    else result = AttemptResult.ERROR; // o Asaas não processou a cobrança

    if (result === AttemptResult.PENDING_ANALYSIS && attempt.getResult() === AttemptResult.PENDING_ANALYSIS) {
      return result;
    }

    await db.transaction(async (tx) => {
      await this.writeAttemptResult(tx, attempt.getAttemptId(), {
        result,
        asaas_payment_id: payment?.id ?? attempt.getAsaasPaymentId(),
        error_code: result === AttemptResult.ERROR ? "NOT_PROCESSED" : result === AttemptResult.REFUSED ? "RISK_ANALYSIS_REPROVED" : null,
        error_message:
          result === AttemptResult.ERROR ? "Cobrança não processada pelo meio de pagamento."
          : result === AttemptResult.REFUSED ? DEFAULT_REFUSAL_MESSAGE : null,
        resolved_by: "RECONCILIATION",
        response_payload: payment ? sanitize(payment) : null,
      }, true);
      await this.applyResult(tx, ctx, result, payment);
    });
    invalidateSubscriptionCache(ctx.barbershopid);
    return result;
  }

  /* --------------------------- Remessa (gravação) --------------------------- */

  /** Grava a remessa como PROCESSING e faz commit ANTES de chamar o meio de pagamento. */
  private async openAttempt(invoice: Invoice, origin: AttemptOriginType, card: PaymentCard, request: Record<string, unknown>): Promise<BillingAttempt> {
    const attemptid = randomUUID().slice(0, 30);
    await db.transaction(async (tx) => {
      const rows: any = await tx.query(
        `SELECT COALESCE(MAX(attempt_number), 0) + 1 AS next FROM billing_attempt WHERE paymentid = ?`,
        [invoice.getPaymentId()]
      );
      await tx.query(
        `INSERT INTO billing_attempt
           (attemptid, paymentid, attempt_number, origin, cardid, card_brand, card_last4, value, result, request_payload, requested_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          attemptid, invoice.getPaymentId(), Number(rows[0].next), origin, card.getCardId(), card.getBrand(), card.getLast4(),
          invoice.getValue(), AttemptResult.PROCESSING, JSON.stringify({ ...request, externalReference: attemptid }), nowWithMs(),
        ]
      );
    });
    return (await this.loadAttempt(attemptid))!;
  }

  /** Fecha a remessa com o retorno e aplica o efeito na fatura e na assinatura, numa transação. */
  private async closeAttempt(
    attempt: BillingAttempt,
    ctx: InvoiceContext,
    payment: AsaasPayment | null,
    failure: AsaasError | null,
    durationMs: number
  ): Promise<ChargeOutcome> {
    let result: AttemptResultType;
    let message: string | null = null;
    let errorCode: string | null = null;

    if (payment) {
      const status = String(payment.status);
      if (PAID_STATUSES.has(status)) {
        result = AttemptResult.APPROVED;
      } else {
        // AWAITING_RISK_ANALYSIS (ou status inesperado): a cobrança existe no Asaas; o webhook/reconciliação resolve.
        if (status !== "AWAITING_RISK_ANALYSIS") console.warn(`[billing] remessa ${attempt.getAttemptId()} com status inesperado ${status}`);
        result = AttemptResult.PENDING_ANALYSIS;
        message = PENDING_MESSAGE;
      }
    } else if (failure!.kind === "TIMEOUT" || failure!.kind === "NETWORK") {
      result = AttemptResult.TIMEOUT;
      errorCode = failure!.kind;
      message = PENDING_MESSAGE;
    } else if (failure!.kind === "HTTP" && failure!.status === 400) {
      result = AttemptResult.REFUSED;
      errorCode = failure!.code ?? "refused";
      message = asaasMessage(failure!, DEFAULT_REFUSAL_MESSAGE);
    } else {
      result = AttemptResult.ERROR;
      errorCode = failure!.code ?? failure!.kind;
      message = ERROR_MESSAGE;
    }

    await db.transaction(async (tx) => {
      await this.writeAttemptResult(tx, attempt.getAttemptId(), {
        result,
        http_status: payment ? 200 : failure!.status,
        error_code: errorCode,
        error_message: result === AttemptResult.REFUSED || result === AttemptResult.ERROR ? message : null,
        asaas_payment_id: payment?.id ?? null,
        response_payload: sanitize(payment ?? failurePayload(failure!)),
        duration_ms: durationMs,
        resolved_by: result === AttemptResult.TIMEOUT || result === AttemptResult.PENDING_ANALYSIS ? null : "SYNC",
      });
      await this.applyResult(tx, ctx, result, payment);
    });

    const invoice = await this.loadInvoice(ctx.invoice.getPaymentId());
    return this.outcome((await this.loadAttempt(attempt.getAttemptId()))!, message, invoice.invoice.getStatus());
  }

  private async writeAttemptResult(tx: TransactionClient, attemptid: string, fields: Record<string, unknown>, onlyIfUnresolved = false): Promise<void> {
    const full: Record<string, unknown> = { ...fields, responded_at: nowWithMs() };
    if (full.response_payload !== undefined && full.response_payload !== null) full.response_payload = JSON.stringify(full.response_payload);
    const cols = Object.keys(full);
    const guard = onlyIfUnresolved ? ` AND result IN ('PROCESSING', 'PENDING_ANALYSIS', 'TIMEOUT')` : ` AND result = 'PROCESSING'`;
    const updated: any = await tx.query(
      `UPDATE billing_attempt SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE attemptid = ?${guard}`,
      [...Object.values(full), attemptid]
    );
    if (updated.affectedRows !== 1) {
      throw new Error(`Remessa ${attemptid} já foi resolvida por outro processo`);
    }
  }

  /**
   * Efeito do resultado na fatura e na assinatura:
   * - APPROVED: fatura PAID com os valores e `activate`;
   * - REFUSED: fatura FAILED e, se for renovação, `markPastDue`; upgrade recusado → fatura CANCELED (`UPGRADE_FAILED`);
   * - ERROR / TIMEOUT / PENDING_ANALYSIS: nada muda (falha do meio de pagamento não é erro de cobrança do cliente).
   */
  private async applyResult(tx: TransactionClient, ctx: InvoiceContext, result: AttemptResultType, payment: AsaasPayment | null): Promise<void> {
    const invoice = ctx.invoice;
    const now = nowBillingDateTime();

    if (result === AttemptResult.APPROVED) {
      if (!canTransition(invoice.getStatus(), InvoiceStatus.PAID)) {
        // Dinheiro cobrado numa fatura que não está mais em aberto: precisa de ação manual (estorno).
        console.error(`[billing] cobrança aprovada na fatura ${invoice.getPaymentId()} em status ${invoice.getStatus()}: verificar estorno`);
        return;
      }
      await tx.query(
        `UPDATE subscription_payment
            SET status = 'PAID', asaas_payment_id = ?, asaas_status = ?, paid_at = ?, paid_value = ?, net_value = ?,
                receipt_url = ?, next_attempt_at = NULL
          WHERE paymentid = ?`,
        [
          payment!.id, String(payment!.status), now, Number(payment!.value),
          payment!.netValue === null || payment!.netValue === undefined ? null : Number(payment!.netValue),
          payment!.transactionReceiptUrl ?? null, invoice.getPaymentId(),
        ]
      );
      await activate(tx, ctx.subscriptionid, invoice, now);
      return;
    }

    if (result === AttemptResult.REFUSED) {
      if (invoice.getOrigin() === InvoiceOrigin.UPGRADE) {
        // Upgrade recusado não fica em aberto nem tem retentativa: o upgrade simplesmente não acontece (card 13).
        if (!canTransition(invoice.getStatus(), InvoiceStatus.CANCELED)) return;
        await tx.query(
          `UPDATE subscription_payment SET status = 'CANCELED', cancel_reason = ?, canceled_at = ?, next_attempt_at = NULL WHERE paymentid = ?`,
          [InvoiceCancelReason.UPGRADE_FAILED, now, invoice.getPaymentId()]
        );
        return;
      }
      if (!canTransition(invoice.getStatus(), InvoiceStatus.FAILED)) return;
      await tx.query(`UPDATE subscription_payment SET status = 'FAILED' WHERE paymentid = ?`, [invoice.getPaymentId()]);
      if (invoice.getOrigin() === InvoiceOrigin.RENEWAL) await markPastDue(tx, ctx.subscriptionid, now);
      return;
    }

    if (result === AttemptResult.PENDING_ANALYSIS && payment) {
      const mapped = mapAsaasPaymentStatus(String(payment.status));
      if (mapped) await tx.query(`UPDATE subscription_payment SET asaas_status = ? WHERE paymentid = ?`, [String(payment.status), invoice.getPaymentId()]);
    }
  }

  /* ------------------------------- Leituras -------------------------------- */

  private async loadInvoice(paymentid: string): Promise<InvoiceContext> {
    const rows: any = await db.query(
      `SELECT p.*, s.barbershopid, s.asaas_customer_id AS customer_id
         FROM subscription_payment p JOIN subscription s ON s.subscriptionid = p.subscriptionid
        WHERE p.paymentid = ?`,
      [paymentid]
    );
    if (rows.length === 0) throw new BillingError(404, "INVOICE_NOT_FOUND", "Fatura não encontrada.");
    return {
      invoice: new Invoice(rows[0]),
      subscriptionid: rows[0].subscriptionid,
      barbershopid: rows[0].barbershopid,
      customerId: rows[0].customer_id ?? null,
    };
  }

  private async loadAttempt(attemptid: string): Promise<BillingAttempt | null> {
    const rows: any = await db.query(`SELECT * FROM billing_attempt WHERE attemptid = ?`, [attemptid]);
    return rows.length > 0 ? new BillingAttempt(rows[0]) : null;
  }

  private async attemptsOf(paymentid: string): Promise<BillingAttempt[]> {
    const rows: any = await db.query(`SELECT * FROM billing_attempt WHERE paymentid = ? ORDER BY attempt_number`, [paymentid]);
    return rows.map((r: any) => new BillingAttempt(r));
  }

  private async unresolvedAttempts(paymentid: string): Promise<BillingAttempt[]> {
    return (await this.attemptsOf(paymentid)).filter((a) => a.isUnresolved());
  }

  private async activeCard(barbershopid: string): Promise<PaymentCard | null> {
    const rows: any = await db.query(`SELECT * FROM payment_card WHERE barbershopid = ? AND status = 'ACTIVE'`, [barbershopid]);
    return rows.length > 0 ? new PaymentCard(rows[0]) : null;
  }

  private outcome(attempt: BillingAttempt, message: string | null, invoiceStatus: string): ChargeOutcome {
    return {
      result: attempt.getResult(),
      attemptid: attempt.getAttemptId(),
      attemptNumber: attempt.getAttemptNumber(),
      message,
      invoiceStatus,
    };
  }
}

function describe(invoice: Invoice): string {
  const br = (ymd: string) => ymd.slice(0, 10).split("-").reverse().join("/");
  const cycle = invoice.getCycle() === "YEARLY" ? "anual" : "mensal";
  return `Barber Admin - assinatura ${cycle} - ${br(invoice.getPeriodStart())} a ${br(invoice.getPeriodEnd())}`;
}

export const billingEngine = new BillingEngine();
