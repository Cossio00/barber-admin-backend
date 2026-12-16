import { randomUUID } from "crypto";
import db, { TransactionClient } from "../dbConfig/db";
import { Plan } from "../Model/Plan";
import { Subscription } from "../Model/Subscription";
import { addDaysToDate, anchorDayOf, computeTrialEndsAt, daysLeftInTrial, nowBillingDateTime } from "../Utils/BillingDates";
import { Invoice } from "../Model/Invoice";
import { InvoiceCancelReasonType, InvoiceOrigin, InvoiceStatus } from "../Utils/InvoiceStatus";
import { AccessLevel, getAccessLevel, SubscriptionStatus } from "../Utils/SubscriptionStatus";
import { lastAttemptDay, retryScheduleFromEnv, suspendedCancelDays } from "../Utils/RetrySchedule";

/**
 * Regras de assinatura da barbearia: trial, consulta, nível de acesso e cache.
 * Controllers e middlewares só tratam HTTP e chamam este módulo.
 */

/** `db` ou a conexão de uma transação: os dois expõem `query`. */
type Queryable = TransactionClient;

/* ------------------------------------------------------------------------- */
/* Planos                                                                    */
/* ------------------------------------------------------------------------- */

/** Planos ativos, na ordem de exibição. */
async function listActivePlans(): Promise<Plan[]> {
  const rows: any = await db.query(`SELECT * FROM plan WHERE active = 1 ORDER BY sort_order ASC`);
  return rows.map((row: any) => new Plan(row));
}

/** Plano usado no trial: o ativo de maior sort_order, para o cliente testar tudo. */
async function getTrialPlanId(q: Queryable): Promise<string> {
  const rows: any = await q.query(
    `SELECT planid FROM plan WHERE active = 1 ORDER BY sort_order DESC LIMIT 1`
  );
  if (rows.length === 0) {
    throw new Error("Nenhum plano ativo para iniciar o trial");
  }
  return rows[0].planid;
}

/* ------------------------------------------------------------------------- */
/* Assinatura                                                                */
/* ------------------------------------------------------------------------- */

/** Cria a assinatura em trial da barbearia. Passe o `tx` quando estiver dentro de uma transação. */
async function createTrialSubscription(q: Queryable, barbershopid: string): Promise<void> {
  const planid = await getTrialPlanId(q);
  await q.query(
    `INSERT INTO subscription (subscriptionid, barbershopid, planid, cycle, price, status, trial_ends_at)
     VALUES (?, ?, ?, 'MONTHLY', NULL, ?, ?)`,
    [randomUUID().slice(0, 30), barbershopid, planid, SubscriptionStatus.TRIALING, computeTrialEndsAt()]
  );
}

async function findSubscription(barbershopid: string): Promise<Subscription | null> {
  const rows: any = await db.query(`SELECT * FROM subscription WHERE barbershopid = ?`, [barbershopid]);
  return rows.length > 0 ? new Subscription(rows[0]) : null;
}

/**
 * Assinatura da barbearia. Barbearia sem assinatura (dado legado) recebe o trial na hora.
 * Se duas requisições criarem ao mesmo tempo, a chave única barra a segunda, que só relê.
 */
async function getOrCreateSubscription(barbershopid: string): Promise<Subscription> {
  const existing = await findSubscription(barbershopid);
  if (existing) return existing;

  // Requisições concorrentes: a perdedora recebe ER_DUP_ENTRY ou, no InnoDB, ER_LOCK_DEADLOCK (lock da chave
  // única). Nos dois casos relê; se o deadlock derrubou todas, tenta mais uma vez.
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await createTrialSubscription(db, barbershopid);
    } catch (err: any) {
      if (err?.code !== "ER_DUP_ENTRY" && err?.code !== "ER_LOCK_DEADLOCK") throw err;
    }
    const created = await findSubscription(barbershopid);
    if (created) return created;
  }
  throw new Error(`Assinatura não encontrada após criar o trial (barbearia ${barbershopid})`);
}

/** Profissionais ativos da barbearia, dono incluso (base do limite de cada plano). */
async function countActiveProfessionals(barbershopid: string): Promise<number> {
  const rows: any = await db.query(
    `SELECT COUNT(*) AS total FROM users WHERE barbershopid = ? AND active = 1`,
    [barbershopid]
  );
  return Number(rows[0].total);
}

export type PlanLimits = { maxBarbers: number | null; active: number };

/**
 * Limite de profissionais que vale agora (card 13): o do plano atual e, com downgrade agendado, o menor dos dois
 * (decisão de 13/12/2026: nunca fica acima do limite quando a troca entra). null = sem limite. Dentro de uma
 * transação, trava a linha da assinatura: cadastros e trocas de plano concorrentes ficam em fila.
 */
async function getPlanLimits(q: Queryable, barbershopid: string): Promise<PlanLimits> {
  const rows: any = await q.query(
    `SELECT p.max_barbers AS current_max, pp.max_barbers AS pending_max, s.pending_planid
       FROM subscription s
       JOIN plan p ON p.planid = s.planid
       LEFT JOIN plan pp ON pp.planid = s.pending_planid
      WHERE s.barbershopid = ? FOR UPDATE`,
    [barbershopid]
  );
  const count: any = await q.query(`SELECT COUNT(*) AS total FROM users WHERE barbershopid = ? AND active = 1`, [barbershopid]);
  const active = Number(count[0].total);
  if (rows.length === 0) return { maxBarbers: null, active };
  const limits = [rows[0].current_max, rows[0].pending_planid ? rows[0].pending_max : null]
    .filter((v: any) => v !== null && v !== undefined)
    .map(Number);
  return { maxBarbers: limits.length > 0 ? Math.min(...limits) : null, active };
}

/** Resumo enviado no login. */
function toLoginSummary(sub: Subscription) {
  const access = sub.getAccessLevel();
  return {
    status: sub.getStatus(),
    access,
    hasAccess: access === "full",
    trial_ends_at: sub.getTrialEndsAt(),
  };
}

/**
 * Renovação em aberto (emitida ou com erro de cobrança), para a tela explicar o atraso (card 16):
 * vencimento, valor, próxima tentativa, prazo antes da suspensão (último dia do calendário) e a última
 * remessa recusada ou com erro. null quando não há renovação em aberto.
 */
async function getBillingIssue(subscriptionid: string) {
  const rows: any = await db.query(
    `SELECT paymentid, value, due_date, next_attempt_at FROM subscription_payment
      WHERE subscriptionid = ? AND origin = ? AND status IN (?, ?)
      ORDER BY due_date DESC LIMIT 1`,
    [subscriptionid, InvoiceOrigin.RENEWAL, InvoiceStatus.ISSUED, InvoiceStatus.FAILED]
  );
  if (rows.length === 0) return null;
  const inv = rows[0];
  const due = String(inv.due_date).slice(0, 10);
  const failures: any = await db.query(
    `SELECT result, error_message, card_brand, card_last4, requested_at FROM billing_attempt
      WHERE paymentid = ? AND result IN ('REFUSED', 'ERROR') ORDER BY requested_at DESC LIMIT 1`,
    [inv.paymentid]
  );
  const f = failures[0];
  return {
    due_date: due,
    value: Number(inv.value),
    next_attempt_at: inv.next_attempt_at ?? null,
    deadline: lastAttemptDay(due, retryScheduleFromEnv()),
    last_failure: f
      ? { result: f.result, message: f.error_message ?? null, card_brand: f.card_brand ?? null, card_last4: f.card_last4 ?? null, attempted_at: f.requested_at }
      : null,
  };
}

/** Dados completos da assinatura (contrato de GET /subscription). */
async function getSubscriptionDetails(barbershopid: string) {
  const sub = await getOrCreateSubscription(barbershopid);

  const planRows: any = await db.query(
    `SELECT planid, name, max_barbers FROM plan WHERE planid IN (?, ?)`,
    [sub.getPlanId(), sub.getPendingPlanId() ?? sub.getPlanId()]
  );
  const planById = (id: string | null) => planRows.find((p: any) => p.planid === id) ?? null;

  const activeProfessionals = await countActiveProfessionals(barbershopid);

  const plan = planById(sub.getPlanId());
  // Troca agendada (card 13): de plano, de ciclo ou dos dois.
  const pendingPlan = sub.hasPendingChange() ? planById(sub.getPendingPlanId() ?? sub.getPlanId()) : null;
  const now = nowBillingDateTime();
  const access = sub.getAccessLevel(now);

  return {
    status: sub.getStatus(),
    access,
    hasAccess: access === "full",
    plan: plan && { planid: plan.planid, name: plan.name, max_barbers: plan.max_barbers },
    cycle: sub.getCycle(),
    price: sub.getPrice(),
    active_professionals: activeProfessionals,
    trial_ends_at: sub.getTrialEndsAt(),
    current_period_end: sub.getCurrentPeriodEnd(),
    sale_date: sub.getSaleDate(),
    cancel_at_period_end: sub.getCancelAtPeriodEnd() === 1,
    pending_plan: pendingPlan && {
      planid: pendingPlan.planid,
      name: pendingPlan.name,
      max_barbers: pendingPlan.max_barbers,
      cycle: sub.getPendingCycle() ?? sub.getCycle(),
      price: sub.getPendingPrice(),
      effective_at: sub.getCurrentPeriodEnd() ? addDaysToDate(sub.getCurrentPeriodEnd()!.slice(0, 10), 1) : null,
    },
    days_left_in_trial:
      sub.getStatus() === SubscriptionStatus.TRIALING ? daysLeftInTrial(sub.getTrialEndsAt(), now) : null,
    // Card 16: atraso e suspensão.
    suspended_at: sub.getStatus() === SubscriptionStatus.SUSPENDED ? sub.getSuspendedAt() : null,
    /** Suspensa: data a partir da qual o job cancela a assinatura. */
    cancels_at:
      sub.getStatus() === SubscriptionStatus.SUSPENDED && sub.getSuspendedAt()
        ? addDaysToDate(sub.getSuspendedAt()!.slice(0, 10), suspendedCancelDays())
        : null,
    billing_issue: await getBillingIssue(sub.getSubscriptionId()),
  };
}

/* ------------------------------------------------------------------------- */
/* Nível de acesso (com cache)                                               */
/* ------------------------------------------------------------------------- */

/**
 * Cache em memória, por processo: guarda status e fim do trial por até 60 s.
 * O nível é recalculado a cada chamada, para um trial que vence no meio do minuto valer na hora.
 *
 * Limitação conhecida: com mais de uma instância da API, invalidar aqui não afeta as outras,
 * que podem ficar até CACHE_TTL_MS com o status antigo. Ao escalar horizontalmente, trocar por
 * um cache compartilhado (ex.: Redis) mantendo a mesma interface.
 */
const CACHE_TTL_MS = 60_000;
const CACHE_SWEEP_THRESHOLD = 1_000;

type CachedAccess = { status: string; trial_ends_at: string | null; expiresAt: number };
const accessCache = new Map<string, CachedAccess>();

function sweepExpired(now: number): void {
  for (const [key, entry] of accessCache) {
    if (entry.expiresAt <= now) accessCache.delete(key);
  }
}

/** Descarta o cache da barbearia. Chamar sempre que a assinatura mudar (webhook, job, cancelamento, troca de plano). */
function invalidateSubscriptionCache(barbershopid: string): void {
  accessCache.delete(barbershopid);
}

/** Nível de acesso da barbearia, com cache de até 60 s. Barbearia sem assinatura recebe o trial na hora. */
async function getBarbershopAccess(barbershopid: string): Promise<{ access: AccessLevel; status: string }> {
  const now = Date.now();
  let entry = accessCache.get(barbershopid);

  if (!entry || entry.expiresAt <= now) {
    const sub = await getOrCreateSubscription(barbershopid);
    entry = { status: sub.getStatus(), trial_ends_at: sub.getTrialEndsAt(), expiresAt: now + CACHE_TTL_MS };
    if (accessCache.size >= CACHE_SWEEP_THRESHOLD) sweepExpired(now);
    accessCache.set(barbershopid, entry);
  }

  return {
    access: getAccessLevel({ status: entry.status, trial_ends_at: entry.trial_ends_at }),
    status: entry.status,
  };
}

/* ------------------------------------------------------------------------- */
/* Transições (sempre dentro da transação de quem chama)                     */
/* ------------------------------------------------------------------------- */

/**
 * Fatura paga: a assinatura fica ativa até o fim do período da fatura.
 * - Fatura de CHECKOUT = nova venda: preenche `sale_date`, define o dia fixo de cobrança pelo início do
 *   período e limpa cancelamento e troca pendente de uma assinatura anterior.
 * - Fatura de RENOVAÇÃO = mesma assinatura: `sale_date` e dia de cobrança não mudam; a troca pendente é
 *   limpa quando a fatura já veio com o plano/ciclo pendente.
 * - `first_paid_at` só é preenchido uma vez na história (base do arrependimento).
 * Cortesia (`comped`) nunca é alterada.
 */
async function activate(q: Queryable, subscriptionid: string, invoice: Invoice, now: string = nowBillingDateTime()): Promise<void> {
  if (invoice.getOrigin() === InvoiceOrigin.UPGRADE) return applyUpgrade(q, subscriptionid, invoice);
  const isNewSale = invoice.getOrigin() === InvoiceOrigin.CHECKOUT;
  const anchor = anchorDayOf(invoice.getPeriodStart().slice(0, 10));
  await q.query(
    `UPDATE subscription
        SET status = 'active',
            current_period_end = ?,
            planid = ?, cycle = ?, price = ?,
            past_due_since = NULL, suspended_at = NULL,
            first_paid_at = COALESCE(first_paid_at, ?),
            sale_date = IF(?, ?, sale_date),
            billing_anchor_day = IF(?, ?, COALESCE(billing_anchor_day, ?)),
            pending_planid = IF(? OR pending_planid = ?, NULL, pending_planid),
            pending_cycle = IF(? OR pending_cycle = ?, NULL, pending_cycle),
            pending_price = IF(pending_planid IS NULL AND pending_cycle IS NULL, NULL, pending_price),
            cancel_at_period_end = IF(?, 0, cancel_at_period_end),
            canceled_at = IF(?, NULL, canceled_at),
            cancel_reason = IF(?, NULL, cancel_reason),
            cancel_reason_detail = IF(?, NULL, cancel_reason_detail)
      WHERE subscriptionid = ? AND status <> 'comped'`,
    [
      invoice.getPeriodEnd(),
      invoice.getPlanId(), invoice.getCycle(), invoice.getValue(),
      now,
      isNewSale, now,
      isNewSale, anchor, anchor,
      isNewSale, invoice.getPlanId(),
      isNewSale, invoice.getCycle(),
      isNewSale, isNewSale, isNewSale, isNewSale,
      subscriptionid,
    ]
  );
}

/**
 * Upgrade pago (card 13): plano novo na hora, com o preço atual da tabela congelado dali em diante. O período,
 * o ciclo e a âncora não mudam; uma troca agendada é descartada (o upgrade a substitui).
 */
async function applyUpgrade(q: Queryable, subscriptionid: string, invoice: Invoice): Promise<void> {
  await q.query(
    `UPDATE subscription s JOIN plan p ON p.planid = ?
        SET s.planid = p.planid, s.price = IF(s.cycle = 'YEARLY', p.price_yearly, p.price_monthly),
            s.pending_planid = NULL, s.pending_cycle = NULL, s.pending_price = NULL
      WHERE s.subscriptionid = ? AND s.status IN ('active', 'past_due') AND s.cycle = ?`,
    [invoice.getPlanId(), subscriptionid, invoice.getCycle()]
  );
}

/** 1ª recusa de uma renovação: acesso total com aviso. Em past_due/suspended, nada muda. */
async function markPastDue(q: Queryable, subscriptionid: string, now: string = nowBillingDateTime()): Promise<void> {
  await q.query(
    `UPDATE subscription SET status = 'past_due', past_due_since = ? WHERE subscriptionid = ? AND status = 'active'`,
    [now, subscriptionid]
  );
}

/**
 * Trial vencido sem assinatura paga. Quem se arrependeu durante o trial (`canceled_at` gravado por `returnToTrial`)
 * termina `canceled`, com a data do pedido; os demais, `expired` (decisão D27-m). Devolve true se mudou.
 */
async function markExpired(q: Queryable, subscriptionid: string, now: string = nowBillingDateTime()): Promise<boolean> {
  const result: any = await q.query(
    `UPDATE subscription SET status = IF(canceled_at IS NULL, 'expired', 'canceled') WHERE subscriptionid = ? AND status = 'trialing' AND trial_ends_at < ?`,
    [subscriptionid, now]
  );
  return Number(result?.affectedRows ?? 0) === 1;
}

/** Somente leitura: tentativas esgotadas, estorno integral ou chargeback. Devolve true se suspendeu. */
async function suspend(q: Queryable, subscriptionid: string, now: string = nowBillingDateTime()): Promise<boolean> {
  const result: any = await q.query(
    `UPDATE subscription SET status = 'suspended', suspended_at = ? WHERE subscriptionid = ? AND status IN ('active', 'past_due')`,
    [now, subscriptionid]
  );
  return Number(result?.affectedRows ?? 0) === 1;
}

/**
 * Volta de um chargeback ganho: a fatura voltou a paga. Reativa só a assinatura que foi suspensa por ela
 * (o período pago termina com essa fatura) e só se o período ainda não acabou. Não mexe em `sale_date`.
 */
async function reinstate(q: Queryable, subscriptionid: string, invoice: Invoice, now: string = nowBillingDateTime()): Promise<void> {
  await q.query(
    `UPDATE subscription SET status = 'active', suspended_at = NULL, past_due_since = NULL
      WHERE subscriptionid = ? AND status = 'suspended' AND current_period_end = ? AND current_period_end >= ?`,
    [subscriptionid, invoice.getPeriodEnd(), now]
  );
}

/** Motivo do cancelamento (card 12), gravado em todo cancelamento. */
async function recordCancelReason(q: Queryable, subscriptionid: string, reason: string, detail: string | null): Promise<void> {
  await q.query(`UPDATE subscription SET cancel_reason = ?, cancel_reason_detail = ? WHERE subscriptionid = ?`, [reason, detail, subscriptionid]);
}

/** Cancelamento no fim do período: o acesso continua até current_period_end e o job não renova. */
async function scheduleCancel(q: Queryable, subscriptionid: string, reason: string, detail: string | null): Promise<boolean> {
  const result: any = await q.query(
    `UPDATE subscription SET cancel_at_period_end = 1, cancel_reason = ?, cancel_reason_detail = ?
      WHERE subscriptionid = ? AND status IN ('active', 'past_due') AND cancel_at_period_end = 0`,
    [reason, detail, subscriptionid]
  );
  return Number(result?.affectedRows ?? 0) === 1;
}

/** Desfaz o cancelamento agendado enquanto o período pago não acabou. */
async function undoScheduledCancel(q: Queryable, subscriptionid: string, now: string = nowBillingDateTime()): Promise<boolean> {
  const result: any = await q.query(
    `UPDATE subscription SET cancel_at_period_end = 0, cancel_reason = NULL, cancel_reason_detail = NULL
      WHERE subscriptionid = ? AND status = 'active' AND cancel_at_period_end = 1 AND current_period_end > ?`,
    [subscriptionid, now]
  );
  return Number(result?.affectedRows ?? 0) === 1;
}

/**
 * Arrependimento de quem assinou durante o trial (decisão do usuário, 13/12/2026): volta para o trial até a
 * data original, como se não tivesse assinado. `first_paid_at` fica (o arrependimento vale uma vez).
 */
async function returnToTrial(q: Queryable, subscriptionid: string, now: string = nowBillingDateTime()): Promise<void> {
  const planid = await getTrialPlanId(q);
  await q.query(
    `UPDATE subscription
        SET status = 'trialing', planid = ?, cycle = 'MONTHLY', price = NULL, current_period_end = NULL,
            sale_date = NULL, billing_anchor_day = NULL, pending_planid = NULL, pending_cycle = NULL, pending_price = NULL,
            cancel_at_period_end = 0, canceled_at = ?, past_due_since = NULL, suspended_at = NULL
      WHERE subscriptionid = ? AND status <> 'comped'`,
    [planid, now, subscriptionid]
  );
}

/** Encerra a assinatura e cancela a fatura em aberto (se houver) com o motivo informado. */
async function markCanceled(
  q: Queryable,
  subscriptionid: string,
  invoiceReason: InvoiceCancelReasonType,
  now: string = nowBillingDateTime()
): Promise<void> {
  await q.query(
    `UPDATE subscription SET status = 'canceled', canceled_at = ?, cancel_at_period_end = 0
      WHERE subscriptionid = ? AND status <> 'comped'`,
    [now, subscriptionid]
  );
  await q.query(
    `UPDATE subscription_payment SET status = ?, cancel_reason = ?, canceled_at = ?, next_attempt_at = NULL
      WHERE subscriptionid = ? AND status IN (?, ?)`,
    [InvoiceStatus.CANCELED, invoiceReason, now, subscriptionid, InvoiceStatus.ISSUED, InvoiceStatus.FAILED]
  );
}

export {
  activate,
  markPastDue,
  suspend,
  reinstate,
  markExpired,
  recordCancelReason,
  scheduleCancel,
  undoScheduledCancel,
  returnToTrial,
  markCanceled,
  listActivePlans,
  findSubscription,
  countActiveProfessionals,
  getPlanLimits,
  createTrialSubscription,
  getOrCreateSubscription,
  getSubscriptionDetails,
  toLoginSummary,
  getBarbershopAccess,
  invalidateSubscriptionCache,
};
