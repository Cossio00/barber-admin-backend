import db from "../dbConfig/db";
import { AsaasError, paymentGateway, PaymentGateway } from "../Integration/Asaas";
import { Invoice } from "../Model/Invoice";
import { Subscription } from "../Model/Subscription";
import { addDaysToDate, nowBillingDateTime } from "../Utils/BillingDates";
import { InvoiceCancelReason, InvoiceOrigin } from "../Utils/InvoiceStatus";
import { SubscriptionStatus } from "../Utils/SubscriptionStatus";
import { BillingEngine, billingEngine } from "./BillingEngine";
import { BillingError } from "./BillingError";
import { CardService } from "./CardService";
import {
  getOrCreateSubscription, invalidateSubscriptionCache, markCanceled, recordCancelReason, returnToTrial,
  scheduleCancel, undoScheduledCancel,
} from "./SubscriptionService";

/**
 * Cancelamento, arrependimento e reativação (card 12).
 *
 * - **Arrependimento:** até 7 dias depois do 1º pagamento da história da barbearia, estorno integral da fatura
 *   da 1ª compra. Vale uma vez. Quem assinou durante o trial volta para o trial; os demais ficam `canceled`.
 * - **Período já vencido** (atraso, renovação em cobrança): cancela na hora; a fatura em aberto para de ser cobrada.
 * - **Suspensa** (falta de pagamento, estorno ou chargeback): cancela na hora, mesmo antes do fim do período.
 * - **Cancelamento normal:** no fim do período pago, sem reembolso; o job não renova e efetiva o `canceled`.
 * - **Reativação:** desfaz o cancelamento agendado enquanto o período não acabou.
 */

export const CANCEL_REASONS = ["PRICE", "NOT_USING", "CLOSED", "MISSING_FEATURES", "SWITCHED_SYSTEM", "OTHER"] as const;
export type CancelReason = (typeof CANCEL_REASONS)[number];

export type CancelType = "REFUND" | "IMMEDIATE" | "END_OF_PERIOD";

export type CancelPreview = {
  type: CancelType;
  refund_value: number | null;
  /** Até quando o acesso continua: fim do período (END_OF_PERIOD) ou fim do trial (REFUND de quem assinou no trial). */
  access_until: string | null;
  back_to_trial: boolean;
};

export type CancelResult = {
  type: CancelType;
  status: string;
  cancel_at_period_end: boolean;
  current_period_end: string | null;
  refunded_value: number | null;
  trial_ends_at: string | null;
};

const REFUND_WINDOW_DAYS = 7;
const DETAIL_MAX = 500;
const CANCELABLE = new Set<string>([SubscriptionStatus.ACTIVE, SubscriptionStatus.PAST_DUE, SubscriptionStatus.SUSPENDED]);

type Plan =
  | { type: "REFUND"; invoices: Invoice[]; backToTrial: boolean }
  | { type: "IMMEDIATE" }
  | { type: "END_OF_PERIOD" };

export class CancellationService {
  private readonly cards: CardService;

  constructor(
    private readonly gateway: PaymentGateway = paymentGateway,
    private readonly engine: BillingEngine = billingEngine
  ) {
    this.cards = new CardService(gateway);
  }

  async preview(barbershopid: string, now = nowBillingDateTime()): Promise<CancelPreview> {
    const sub = await getOrCreateSubscription(barbershopid);
    this.assertCancelable(sub);
    const plan = await this.plan(sub, now);
    if (plan.type === "REFUND") {
      return {
        type: "REFUND",
        refund_value: totalPaid(plan.invoices),
        access_until: plan.backToTrial ? sub.getTrialEndsAt() : null,
        back_to_trial: plan.backToTrial,
      };
    }
    if (plan.type === "IMMEDIATE") return { type: "IMMEDIATE", refund_value: null, access_until: null, back_to_trial: false };
    return { type: "END_OF_PERIOD", refund_value: null, access_until: sub.getCurrentPeriodEnd(), back_to_trial: false };
  }

  async cancel(barbershopid: string, reasonInput: unknown, detailInput: unknown): Promise<CancelResult> {
    const { reason, detail } = validateReason(reasonInput, detailInput);
    return this.locked(barbershopid, async () => {
      // Uma cobrança sem resposta pode ter sido aprovada: resolve antes de decidir (pode mudar o período).
      await this.settlePendingCharges(barbershopid);

      const sub = await getOrCreateSubscription(barbershopid);
      this.assertCancelable(sub);
      const now = nowBillingDateTime();
      const plan = await this.plan(sub, now);

      if (plan.type === "REFUND") return this.cancelWithRefund(sub, plan.invoices, plan.backToTrial, reason, detail);

      if (plan.type === "IMMEDIATE") {
        await db.transaction(async (tx) => {
          await markCanceled(tx, sub.getSubscriptionId(), InvoiceCancelReason.SUBSCRIPTION_CANCELED, now);
          await recordCancelReason(tx, sub.getSubscriptionId(), reason, detail);
        });
        return this.result("IMMEDIATE", barbershopid, null);
      }

      await db.transaction(async (tx) => {
        if (!(await scheduleCancel(tx, sub.getSubscriptionId(), reason, detail))) {
          throw new BillingError(409, "ALREADY_CANCELED", "O cancelamento já está agendado.");
        }
      });
      return this.result("END_OF_PERIOD", barbershopid, null);
    });
  }

  async reactivate(barbershopid: string): Promise<CancelResult> {
    return this.locked(barbershopid, async () => {
      const sub = await getOrCreateSubscription(barbershopid);
      const now = nowBillingDateTime();
      if (sub.getStatus() === SubscriptionStatus.CANCELED) {
        throw new BillingError(409, "USE_CHECKOUT", "A assinatura já foi encerrada. Para voltar, assine novamente.");
      }
      const scheduled = sub.getStatus() === SubscriptionStatus.ACTIVE && Number(sub.getCancelAtPeriodEnd()) === 1;
      if (!scheduled || !sub.getCurrentPeriodEnd() || sub.getCurrentPeriodEnd()! <= now) {
        throw new BillingError(409, "NOTHING_TO_REACTIVATE", "Não há cancelamento agendado para desfazer.");
      }
      if (!(await this.cards.getActiveCard(barbershopid))) {
        throw new BillingError(409, "NO_PAYMENT_METHOD", "Cadastre os dados de pagamento para reativar a assinatura.");
      }
      await db.transaction(async (tx) => {
        if (!(await undoScheduledCancel(tx, sub.getSubscriptionId(), now))) {
          throw new BillingError(409, "NOTHING_TO_REACTIVATE", "Não há cancelamento agendado para desfazer.");
        }
      });
      return this.result("END_OF_PERIOD", barbershopid, null);
    });
  }

  /* ----------------------------------------------------------------------- */

  private assertCancelable(sub: Subscription): void {
    if (!CANCELABLE.has(sub.getStatus())) {
      throw new BillingError(409, "NOTHING_TO_CANCEL", "Não há assinatura paga para cancelar.");
    }
    // Suspensa com cancelamento agendado (ex.: chargeback depois de agendar): pode encerrar já.
    if (sub.getStatus() !== SubscriptionStatus.SUSPENDED && Number(sub.getCancelAtPeriodEnd()) === 1) {
      throw new BillingError(409, "ALREADY_CANCELED", "O cancelamento já está agendado.");
    }
  }

  /** Decide o tipo de cancelamento. */
  private async plan(sub: Subscription, now: string): Promise<Plan> {
    // Já está em somente leitura: não há acesso a manter até o fim do período.
    if (sub.getStatus() === SubscriptionStatus.SUSPENDED) return { type: "IMMEDIATE" };
    const invoices = await this.regretInvoices(sub, now);
    if (invoices) {
      const trialEnd = sub.getTrialEndsAt();
      return { type: "REFUND", invoices, backToTrial: !!trialEnd && trialEnd > now };
    }
    const periodEnd = sub.getCurrentPeriodEnd();
    if (!periodEnd || periodEnd < now) return { type: "IMMEDIATE" };
    return { type: "END_OF_PERIOD" };
  }

  /**
   * Faturas a estornar no arrependimento, ou null se não vale: a 1ª fatura paga da história da barbearia (a
   * assinatura é uma linha só por barbearia), ainda PAID, dentro de 7 dias de `first_paid_at`, mais as diferenças
   * de upgrade pagas desde então (card 13: o estorno é integral). Vale uma vez: se qualquer fatura já teve estorno
   * ou chargeback, o arrependimento foi usado (não depende de comparar horários).
   */
  private async regretInvoices(sub: Subscription, now: string): Promise<Invoice[] | null> {
    const firstPaid = sub.getFirstPaidAt();
    if (!firstPaid) return null;
    const deadline = `${addDaysToDate(firstPaid.slice(0, 10), REFUND_WINDOW_DAYS)} ${firstPaid.slice(11, 19)}`;
    if (now > deadline) return null;
    const rows: any = await db.query(
      `SELECT * FROM subscription_payment WHERE subscriptionid = ? AND paid_at IS NOT NULL ORDER BY paid_at, created_at, paymentid`,
      [sub.getSubscriptionId()]
    );
    const used = rows.some((r: any) => Number(r.refunded_value ?? 0) > 0 || ["REFUND", "CHARGEBACK"].includes(r.cancel_reason));
    if (used) return null;
    const invoices = rows.map((r: any) => new Invoice(r));
    const first = invoices.find((i: Invoice) => i.getOrigin() !== InvoiceOrigin.UPGRADE);
    if (!first || first.getStatus() !== "PAID" || !first.getAsaasPaymentId()) return null;
    const upgrades = invoices.filter((i: Invoice) => i.getOrigin() === InvoiceOrigin.UPGRADE && i.getStatus() === "PAID" && i.getAsaasPaymentId());
    return [first, ...upgrades];
  }

  /**
   * Estorno integral e encerramento, sob o lock de cada fatura (o webhook do estorno espera e só registra os
   * valores). Primeiro estorna tudo no Asaas, depois grava numa transação: se um estorno falhar, nada muda no
   * banco e a nova tentativa pula o que o Asaas já mostra estornado (não estorna duas vezes).
   */
  private async cancelWithRefund(sub: Subscription, invoices: Invoice[], backToTrial: boolean, reason: CancelReason, detail: string | null): Promise<CancelResult> {
    const total = totalPaid(invoices);

    const locked = await withLocks(invoices.map((i) => `charge:${i.getPaymentId()}`), async () => {
      try {
        for (const invoice of invoices) {
          const paymentId = invoice.getAsaasPaymentId()!;
          const current = await this.gateway.getPayment(paymentId);
          if (String(current.status) !== "REFUNDED") await this.gateway.refundPayment(paymentId);
        }
      } catch (err) {
        if (err instanceof AsaasError) {
          if (err.kind === "NOT_CONFIGURED") throw new BillingError(503, "PAYMENT_NOT_CONFIGURED", err.message);
          throw new BillingError(502, "REFUND_FAILED", "Não foi possível estornar o pagamento agora. Tente novamente em instantes ou fale com o suporte.");
        }
        throw err;
      }

      const now = nowBillingDateTime();
      await db.transaction(async (tx) => {
        for (const invoice of invoices) {
          await tx.query(
            `UPDATE subscription_payment
                SET status = 'CANCELED', cancel_reason = ?, canceled_at = ?, refunded_value = ?, asaas_status = 'REFUNDED', next_attempt_at = NULL
              WHERE paymentid = ? AND status = 'PAID'`,
            [InvoiceCancelReason.REFUND, now, Number(invoice.getPaidValue() ?? invoice.getValue()), invoice.getPaymentId()]
          );
        }
        if (backToTrial) {
          await tx.query(
            `UPDATE subscription_payment SET status = 'CANCELED', cancel_reason = ?, canceled_at = ?, next_attempt_at = NULL
              WHERE subscriptionid = ? AND status IN ('ISSUED', 'FAILED')`,
            [InvoiceCancelReason.SUBSCRIPTION_CANCELED, now, sub.getSubscriptionId()]
          );
          await returnToTrial(tx, sub.getSubscriptionId(), now);
        } else {
          await markCanceled(tx, sub.getSubscriptionId(), InvoiceCancelReason.SUBSCRIPTION_CANCELED, now);
        }
        await recordCancelReason(tx, sub.getSubscriptionId(), reason, detail);
      });
    });
    if (!locked) {
      throw new BillingError(409, "CHARGE_IN_PROGRESS", "Há uma operação de pagamento em andamento. Tente novamente em instantes.");
    }
    return this.result("REFUND", sub.getBarbershopId(), total);
  }

  /** Reconcilia remessas sem resposta das faturas em aberto; se continuarem sem resposta, 409. */
  private async settlePendingCharges(barbershopid: string): Promise<void> {
    const sql = `SELECT a.attemptid FROM billing_attempt a
                   JOIN subscription_payment p ON p.paymentid = a.paymentid
                   JOIN subscription s ON s.subscriptionid = p.subscriptionid
                  WHERE s.barbershopid = ? AND p.status IN ('ISSUED', 'FAILED') AND a.result IN ('PROCESSING', 'PENDING_ANALYSIS', 'TIMEOUT')`;
    const pending: any = await db.query(sql, [barbershopid]);
    if (pending.length === 0) return;
    for (const row of pending) await this.engine.reconcile(row.attemptid);
    if (((await db.query(sql, [barbershopid])) as any[]).length > 0) {
      throw new BillingError(409, "PAYMENT_PROCESSING", "Há um pagamento sendo confirmado. Aguarde alguns instantes e tente novamente.");
    }
  }

  private async locked<T>(barbershopid: string, fn: () => Promise<T>): Promise<T> {
    try {
      // Mesmo lock do checkout e da troca de cartão.
      const locked = await db.withLock(`checkout:${barbershopid}`, 0, fn);
      if (!locked.acquired) {
        throw new BillingError(409, "CHECKOUT_IN_PROGRESS", "Já existe uma operação de pagamento em andamento para esta barbearia. Aguarde alguns segundos.");
      }
      return locked.result;
    } finally {
      invalidateSubscriptionCache(barbershopid);
    }
  }

  private async result(type: CancelType, barbershopid: string, refunded: number | null): Promise<CancelResult> {
    invalidateSubscriptionCache(barbershopid);
    const sub = await getOrCreateSubscription(barbershopid);
    return {
      type,
      status: sub.getStatus(),
      cancel_at_period_end: Number(sub.getCancelAtPeriodEnd()) === 1,
      current_period_end: sub.getCurrentPeriodEnd(),
      refunded_value: refunded,
      trial_ends_at: sub.getStatus() === SubscriptionStatus.TRIALING ? sub.getTrialEndsAt() : null,
    };
  }
}

function totalPaid(invoices: Invoice[]): number {
  return Math.round(invoices.reduce((sum, i) => sum + Number(i.getPaidValue() ?? i.getValue()), 0) * 100) / 100;
}

/** Pega os locks em sequência (sempre na mesma ordem: a do arrependimento). false se algum estava ocupado. */
async function withLocks(names: string[], fn: () => Promise<void>): Promise<boolean> {
  if (names.length === 0) {
    await fn();
    return true;
  }
  const [first, ...rest] = names;
  const locked = await db.withLock(first, 10, () => withLocks(rest, fn));
  return locked.acquired && locked.result;
}

function validateReason(reason: unknown, detail: unknown): { reason: CancelReason; detail: string | null } {
  if (typeof reason !== "string" || !CANCEL_REASONS.includes(reason as CancelReason)) {
    throw new BillingError(400, "INVALID_REASON", "Informe o motivo do cancelamento.");
  }
  const text = typeof detail === "string" ? detail.trim() : "";
  if (text.length > DETAIL_MAX) throw new BillingError(400, "INVALID_REASON", `O detalhe do motivo deve ter até ${DETAIL_MAX} caracteres.`);
  if (reason === "OTHER" && !text) throw new BillingError(400, "INVALID_REASON", "Descreva o motivo do cancelamento.");
  return { reason: reason as CancelReason, detail: text || null };
}

export const cancellationService = new CancellationService();
