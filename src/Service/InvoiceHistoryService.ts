import db from "../dbConfig/db";

/**
 * Histórico de faturas da barbearia (card 13), das mais recentes para as mais antigas (vencimento e início do período).
 * Só a fatura: as tentativas de cobrança e o motivo da recusa não saem daqui (decisão D27-i). Nunca expõe ids do Asaas.
 */

export type InvoiceView = {
  paymentid: string;
  origin: string;
  plan_name: string | null;
  cycle: string;
  status: string;
  value: number;
  paid_value: number | null;
  net_value: number | null;
  refunded_value: number;
  due_date: string;
  period_start: string;
  period_end: string;
  paid_at: string | null;
  receipt_url: string | null;
  next_attempt_at: string | null;
  canceled_at: string | null;
  cancel_reason: string | null;
};

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

export async function listInvoices(barbershopid: string): Promise<InvoiceView[]> {
  const invoices: any = await db.query(
    `SELECT p.*, pl.name AS plan_name
       FROM subscription_payment p
       JOIN subscription s ON s.subscriptionid = p.subscriptionid
       LEFT JOIN plan pl ON pl.planid = p.planid
      WHERE s.barbershopid = ?
      ORDER BY p.due_date DESC, p.period_start DESC, p.created_at DESC, p.paymentid DESC`,
    [barbershopid]
  );
  return invoices.map((i: any) => ({
    paymentid: i.paymentid,
    origin: i.origin,
    plan_name: i.plan_name ?? null,
    cycle: i.cycle,
    status: i.status,
    value: Number(i.value),
    paid_value: num(i.paid_value),
    net_value: num(i.net_value),
    refunded_value: Number(i.refunded_value ?? 0),
    due_date: String(i.due_date).slice(0, 10),
    period_start: i.period_start,
    period_end: i.period_end,
    paid_at: i.paid_at ?? null,
    receipt_url: i.receipt_url ?? null,
    next_attempt_at: i.next_attempt_at ?? null,
    canceled_at: i.canceled_at ?? null,
    cancel_reason: i.cancel_reason ?? null,
  }));
}
