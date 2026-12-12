import { randomUUID } from "crypto";
import db, { TransactionClient } from "../dbConfig/db";
import { Plan } from "../Model/Plan";
import { Subscription } from "../Model/Subscription";
import { computeTrialEndsAt, daysLeftInTrial, nowBillingDateTime } from "../Utils/BillingDates";
import { AccessLevel, getAccessLevel, SubscriptionStatus } from "../Utils/SubscriptionStatus";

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

  try {
    await createTrialSubscription(db, barbershopid);
  } catch (err: any) {
    if (err?.code !== "ER_DUP_ENTRY") throw err;
  }

  const created = await findSubscription(barbershopid);
  if (!created) {
    throw new Error(`Assinatura não encontrada após criar o trial (barbearia ${barbershopid})`);
  }
  return created;
}

/** Profissionais ativos da barbearia, dono incluso (base do limite de cada plano). */
async function countActiveProfessionals(barbershopid: string): Promise<number> {
  const rows: any = await db.query(
    `SELECT COUNT(*) AS total FROM users WHERE barbershopid = ? AND active = 1`,
    [barbershopid]
  );
  return Number(rows[0].total);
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
  const pendingPlan = sub.getPendingPlanId() ? planById(sub.getPendingPlanId()) : null;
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
      cycle: sub.getPendingCycle(),
    },
    days_left_in_trial:
      sub.getStatus() === SubscriptionStatus.TRIALING ? daysLeftInTrial(sub.getTrialEndsAt(), now) : null,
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

export {
  listActivePlans,
  findSubscription,
  countActiveProfessionals,
  createTrialSubscription,
  getOrCreateSubscription,
  getSubscriptionDetails,
  toLoginSummary,
  getBarbershopAccess,
  invalidateSubscriptionCache,
};
