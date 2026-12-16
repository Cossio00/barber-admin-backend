/**
 * Status e regras da fatura (subscription_payment) e da remessa (billing_attempt).
 *
 * A fatura tem um status NOSSO, com 4 valores. O status bruto do Asaas fica à parte
 * (subscription_payment.asaas_status), só para suporte.
 */

export const InvoiceStatus = {
  ISSUED: "ISSUED", // emitida (também enquanto uma remessa está em análise de risco)
  PAID: "PAID", // paga
  FAILED: "FAILED", // erro de cobrança
  CANCELED: "CANCELED", // não será mais cobrada
} as const;
export type InvoiceStatusType = (typeof InvoiceStatus)[keyof typeof InvoiceStatus];

/** UPGRADE (card 13): diferença proporcional de um upgrade no meio do período; não muda o período pago. */
export const InvoiceOrigin = { CHECKOUT: "CHECKOUT", RENEWAL: "RENEWAL", UPGRADE: "UPGRADE" } as const;
export type InvoiceOriginType = (typeof InvoiceOrigin)[keyof typeof InvoiceOrigin];

export const InvoiceCancelReason = {
  CHECKOUT_REPLACED: "CHECKOUT_REPLACED",
  ABANDONED: "ABANDONED",
  TRIAL_EXPIRED: "TRIAL_EXPIRED",
  REFUND: "REFUND",
  CHARGEBACK: "CHARGEBACK",
  SUBSCRIPTION_CANCELED: "SUBSCRIPTION_CANCELED",
  UPGRADE_FAILED: "UPGRADE_FAILED", // cobrança do upgrade recusada ou não processada: o upgrade não acontece
  PLAN_CHANGED: "PLAN_CHANGED", // renovação em aberto trocada por outra, com o plano novo (decisão D27-e)
} as const;
export type InvoiceCancelReasonType = (typeof InvoiceCancelReason)[keyof typeof InvoiceCancelReason];

export const AttemptOrigin = { CHECKOUT: "CHECKOUT", SCHEDULED: "SCHEDULED", CARD_UPDATE: "CARD_UPDATE", UPGRADE: "UPGRADE" } as const;
export type AttemptOriginType = (typeof AttemptOrigin)[keyof typeof AttemptOrigin];

export const AttemptResult = {
  PROCESSING: "PROCESSING", // gravada antes de chamar o Asaas
  APPROVED: "APPROVED",
  REFUSED: "REFUSED",
  PENDING_ANALYSIS: "PENDING_ANALYSIS",
  ERROR: "ERROR",
  TIMEOUT: "TIMEOUT",
} as const;
export type AttemptResultType = (typeof AttemptResult)[keyof typeof AttemptResult];

/** Remessas sem resposta definitiva: enquanto existir uma, a fatura não pode ser cobrada de novo. */
export const UNRESOLVED_ATTEMPT_RESULTS: ReadonlySet<AttemptResultType> = new Set([
  AttemptResult.PROCESSING,
  AttemptResult.PENDING_ANALYSIS,
  AttemptResult.TIMEOUT,
]);

/** Fatura em aberto: ainda pode ser cobrada. */
export function isOpenInvoice(status: InvoiceStatusType): boolean {
  return status === InvoiceStatus.ISSUED || status === InvoiceStatus.FAILED;
}

const ASAAS_TO_INVOICE: Record<string, InvoiceStatusType> = {
  PENDING: InvoiceStatus.ISSUED,
  AWAITING_RISK_ANALYSIS: InvoiceStatus.ISSUED,
  CONFIRMED: InvoiceStatus.PAID,
  RECEIVED: InvoiceStatus.PAID,
  RECEIVED_IN_CASH: InvoiceStatus.PAID,
  REFUNDED: InvoiceStatus.CANCELED,
  CHARGEBACK_REQUESTED: InvoiceStatus.CANCELED,
  CHARGEBACK_DISPUTE: InvoiceStatus.CANCELED,
  AWAITING_CHARGEBACK_REVERSAL: InvoiceStatus.CANCELED,
};

/**
 * Traduz o status de uma cobrança do Asaas para o status da fatura.
 * Devolve null para status desconhecidos ou que não mudam a fatura sozinhos
 * (ex.: OVERDUE e REFUND_REQUESTED): quem chama decide e registra.
 */
export function mapAsaasPaymentStatus(asaasStatus: string | null | undefined): InvoiceStatusType | null {
  if (!asaasStatus) return null;
  return ASAAS_TO_INVOICE[asaasStatus] ?? null;
}

const ALLOWED_TRANSITIONS: Record<InvoiceStatusType, ReadonlySet<InvoiceStatusType>> = {
  ISSUED: new Set([InvoiceStatus.PAID, InvoiceStatus.FAILED, InvoiceStatus.CANCELED]),
  // FAILED -> FAILED: uma nova remessa recusada mantém a fatura com erro.
  FAILED: new Set([InvoiceStatus.PAID, InvoiceStatus.FAILED, InvoiceStatus.CANCELED]),
  // Paga só sai para cancelada (estorno integral ou chargeback).
  PAID: new Set([InvoiceStatus.CANCELED]),
  CANCELED: new Set(),
};

/** true quando a fatura pode ir de `from` para `to`. */
export function canTransition(from: InvoiceStatusType, to: InvoiceStatusType): boolean {
  return ALLOWED_TRANSITIONS[from]?.has(to) ?? false;
}
