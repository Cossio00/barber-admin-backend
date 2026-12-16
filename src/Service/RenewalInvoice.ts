import { randomUUID } from "crypto";
import { TransactionClient } from "../dbConfig/db";
import { anchorDayOf, BillingCycleType, computeBillingPeriod } from "../Utils/BillingDates";

export type RenewalInvoiceInput = {
  subscriptionid: string;
  planid: string;
  cycle: BillingCycleType;
  value: number;
  /** Vencimento = início do período (dia seguinte ao fim do período pago). */
  dueDate: string;
  anchorDay: number | null;
  /** Quando a cobrança deve ser tentada (calendário de retentativas). */
  nextAttemptAt: string | null;
};

/**
 * Grava uma fatura de renovação (ISSUED) com o período calculado pelo ciclo e pelo dia fixo de cobrança.
 * Usada pelo agendador (renovação do dia) e pela troca de plano com a renovação em aberto (decisão D27-e).
 * Devolve o paymentid. Pode lançar ER_DUP_ENTRY (`uq_payment_open`) se já houver outra fatura em aberto.
 */
export async function insertRenewalInvoice(q: TransactionClient, input: RenewalInvoiceInput): Promise<string> {
  const period = computeBillingPeriod(input.dueDate, input.cycle, input.anchorDay ?? anchorDayOf(input.dueDate));
  const paymentid = randomUUID().slice(0, 30);
  await q.query(
    `INSERT INTO subscription_payment
       (paymentid, subscriptionid, origin, planid, cycle, value, status, due_date, period_start, period_end, next_attempt_at)
     VALUES (?, ?, 'RENEWAL', ?, ?, ?, 'ISSUED', ?, ?, ?, ?)`,
    [
      paymentid, input.subscriptionid, input.planid, input.cycle, input.value,
      input.dueDate, period.periodStart, period.periodEnd, input.nextAttemptAt,
    ]
  );
  return paymentid;
}

/** Período que a fatura de renovação cobriria, para conferir duplicidade antes de gravar. */
export function renewalPeriodStart(dueDate: string, cycle: BillingCycleType, anchorDay: number | null): string {
  return computeBillingPeriod(dueDate, cycle, anchorDay ?? anchorDayOf(dueDate)).periodStart;
}
