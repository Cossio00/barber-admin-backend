import db from "../dbConfig/db";

/**
 * Histórico de faturas da barbearia (card 13), das mais recentes para as mais antigas (vencimento e início do período), com as remessas de cada
 * uma em ordem. Nunca expõe ids do Asaas, token do cartão nem payloads.
 */

export type AttemptView = {
  attempt_number: number;
  origin: string;
  result: string;
  card_brand: string | null;
  card_last4: string | null;
  message: string | null;
  requested_at: string;
};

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
  attempts: AttemptView[];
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
  if (invoices.length === 0) return [];

  const ids = invoices.map((i: any) => i.paymentid);
  const attempts: any = await db.query(
    `SELECT paymentid, attempt_number, origin, result, card_brand, card_last4, error_message, requested_at
       FROM billing_attempt WHERE paymentid IN (${ids.map(() => "?").join(", ")})
      ORDER BY paymentid, attempt_number`,
    ids
  );
  const byInvoice = new Map<string, AttemptView[]>();
  for (const a of attempts) {
    const list = byInvoice.get(a.paymentid) ?? [];
    list.push({
      attempt_number: Number(a.attempt_number),
      origin: a.origin,
      result: a.result,
      card_brand: a.card_brand ?? null,
      card_last4: a.card_last4 ?? null,
      message: a.error_message ?? null,
      requested_at: String(a.requested_at).slice(0, 19),
    });
    byInvoice.set(a.paymentid, list);
  }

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
    attempts: byInvoice.get(i.paymentid) ?? [],
  }));
}
