import { randomUUID } from "crypto";
import db, { TransactionClient } from "../dbConfig/db";
import { Plan } from "../Model/Plan";
import { Subscription } from "../Model/Subscription";
import ApiResponse from "../Utils/apiResponse";
import { computeTrialEndsAt, daysLeftInTrial, nowBillingDateTime } from "../Utils/BillingDates";
import { getAccessLevel, SubscriptionStatus } from "../Utils/SubscriptionStatus";

/** `db` ou a conexão de uma transação: os dois expõem `query`. */
type Queryable = TransactionClient;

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

/** Cria a assinatura em trial da barbearia. Use o `tx` quando estiver dentro de uma transação. */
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

/** Resumo enviado no login. */
function buildLoginSummary(sub: Subscription) {
  const access = sub.getAccessLevel();
  return {
    status: sub.getStatus(),
    access,
    hasAccess: access === "full",
    trial_ends_at: sub.getTrialEndsAt(),
  };
}

async function getPlans(req: any, res: any) {
  try {
    const rows: any = await db.query(
      `SELECT * FROM plan WHERE active = 1 ORDER BY sort_order ASC`
    );

    const plans = rows.map((row: any) => {
      const plan = new Plan(row);
      return {
        planid: plan.getPlanId(),
        name: plan.getName(),
        description: plan.getDescription(),
        max_barbers: plan.getMaxBarbers(),
        price_monthly: plan.getPriceMonthly(),
        price_yearly: plan.getPriceYearly(),
      };
    });

    return ApiResponse.success(res, "Planos", plans);
  } catch (err: any) {
    console.error("Error fetching plans:", err);
    return ApiResponse.error(res, "Erro ao buscar os planos", "DB_SELECT_FAILED", 500);
  }
}

async function getSubscription(req: any, res: any) {
  const barbershopid = req.barbershopid;

  try {
    const sub = await getOrCreateSubscription(barbershopid);

    const planRows: any = await db.query(
      `SELECT planid, name, max_barbers FROM plan WHERE planid IN (?, ?)`,
      [sub.getPlanId(), sub.getPendingPlanId() ?? sub.getPlanId()]
    );
    const planById = (id: string | null) => planRows.find((p: any) => p.planid === id) ?? null;

    const countRows: any = await db.query(
      `SELECT COUNT(*) AS total FROM users WHERE barbershopid = ? AND active = 1`,
      [barbershopid]
    );

    const plan = planById(sub.getPlanId());
    const pendingPlan = sub.getPendingPlanId() ? planById(sub.getPendingPlanId()) : null;
    const now = nowBillingDateTime();
    const access = getAccessLevel({ status: sub.getStatus(), trial_ends_at: sub.getTrialEndsAt() }, now);

    return ApiResponse.success(res, "Assinatura", {
      status: sub.getStatus(),
      access,
      hasAccess: access === "full",
      plan: plan && { planid: plan.planid, name: plan.name, max_barbers: plan.max_barbers },
      cycle: sub.getCycle(),
      price: sub.getPrice(),
      active_professionals: Number(countRows[0].total),
      trial_ends_at: sub.getTrialEndsAt(),
      current_period_end: sub.getCurrentPeriodEnd(),
      cancel_at_period_end: sub.getCancelAtPeriodEnd() === 1,
      pending_plan: pendingPlan && {
        planid: pendingPlan.planid,
        name: pendingPlan.name,
        max_barbers: pendingPlan.max_barbers,
        cycle: sub.getPendingCycle(),
      },
      days_left_in_trial:
        sub.getStatus() === SubscriptionStatus.TRIALING ? daysLeftInTrial(sub.getTrialEndsAt(), now) : null,
    });
  } catch (err: any) {
    console.error("Error fetching subscription:", err);
    return ApiResponse.error(res, "Erro ao buscar a assinatura", "DB_SELECT_FAILED", 500);
  }
}

export {
  getPlans,
  getSubscription,
  createTrialSubscription,
  getOrCreateSubscription,
  buildLoginSummary,
};
