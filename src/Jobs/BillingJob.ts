import db from "../dbConfig/db";
import { BillingEngine, billingEngine } from "../Service/BillingEngine";
import { BillingError } from "../Service/BillingError";
import {
  invalidateSubscriptionCache, markCanceled, markExpired, markPastDue, suspend,
} from "../Service/SubscriptionService";
import { finishRun, hasCompletedSince, JobRunOrigin, startRun } from "../Service/JobRunService";
import { insertRenewalInvoice, renewalPeriodStart } from "../Service/RenewalInvoice";
import { WebhookService, webhookService } from "../Service/WebhookService";
import { addDaysToDate, billingDate, BillingCycleType, toBillingDateTime } from "../Utils/BillingDates";
import { AttemptOrigin, AttemptResult, InvoiceCancelReason } from "../Utils/InvoiceStatus";
import { firstAttemptAt, nextAttemptAfterRefusal, retryScheduleFromEnv, suspendedCancelDays } from "../Utils/RetrySchedule";

/**
 * Rotinas de cobrança (card 10), agendadas em Jobs/scheduler.ts ou executadas à mão (`npm run billing:job`).
 * Cada rotina é uma lista de etapas (ROUTINES, decisão D27-d): `faturamento` cuida da manutenção e gera as faturas;
 * `cobranca` só reconcilia e cobra. Sem rotina informada, roda tudo. Etapas, nesta ordem:
 *  1. reprocessar webhooks que falharam;
 *  2. reconciliar remessas sem resposta;
 *  3. expirar trials;
 *  4. cancelar faturas de checkout abandonadas (e de upgrade que ficaram sem cobrança);
 *  5. efetivar cancelamentos agendados;
 *  6. gerar as faturas de renovação;
 *  7. cobrar as renovações (vencimento e retentativas do calendário);
 *  8. cancelar suspensões longas.
 *
 * Cada etapa é isolada (uma falha é logada e não impede as seguintes) e o job é idempotente: rodar duas vezes
 * no mesmo dia não gera faturas nem remessas novas na segunda. Datas comparadas no horário de Brasília,
 * sempre pelo `now` passado (nunca o NOW() do MySQL, que segue o fuso do servidor).
 */

export type JobSummary = {
  reprocessados: number;
  reconciliadas: number;
  expirados: number;
  abandonadas: number;
  cancelados: number;
  faturas: number;
  remessas: number;
  aprovadas: number;
  recusadas: number;
  erros: number;
  pendentes: number;
  suspensas: number;
  falhas: number;
};

type StepName =
  | "reprocessar webhooks" | "reconciliar remessas" | "expirar trials" | "faturas abandonadas"
  | "efetivar cancelamentos" | "gerar renovações" | "cobrar renovações" | "cancelar suspensões longas";

/** Etapas de cada rotina. Para separar mais horários, basta criar outra rotina aqui e agendá-la no scheduler. */
export const ROUTINES = {
  faturamento: [
    "reprocessar webhooks", "reconciliar remessas", "expirar trials", "faturas abandonadas",
    "efetivar cancelamentos", "gerar renovações", "cancelar suspensões longas",
  ],
  cobranca: ["reconciliar remessas", "cobrar renovações"],
} as const satisfies Record<string, readonly StepName[]>;
export type RoutineName = keyof typeof ROUTINES;

export type JobOptions = {
  /** Rotina a executar; ausente = todas as etapas. */
  routine?: RoutineName;
  /** Quanto esperar se outra execução estiver em andamento (padrão 0: ignora esta). */
  waitSeconds?: number;
  /** Quem disparou, para o registro da execução (padrão MANUAL). */
  origin?: JobRunOrigin;
  /** Não roda se a rotina já foi concluída desde este horário ("YYYY-MM-DD HH:MM:SS", Brasília). */
  unlessCompletedSince?: string;
  now?: Date;
  engine?: BillingEngine;
  webhooks?: WebhookService;
};

export type JobResult = { ran: false; reason: "LOCKED" | "ALREADY_RAN" } | { ran: true; summary: JobSummary };

const WEBHOOK_MAX_PROCESS_ATTEMPTS = 4; // 1 na chegada + até 3 reprocessamentos
const UNRESOLVED_SQL = `('PROCESSING', 'PENDING_ANALYSIS', 'TIMEOUT')`;
/** Fatura sem remessa aguardando resposta: só essas podem ser canceladas pelo job. */
const NO_UNRESOLVED_ATTEMPT = `NOT EXISTS (SELECT 1 FROM billing_attempt a WHERE a.paymentid = p.paymentid AND a.result IN ${UNRESOLVED_SQL})`;

export function formatSummary(s: JobSummary): string {
  return Object.entries(s).map(([k, v]) => `${k}=${v}`).join(" ");
}

const emptySummary = (): JobSummary => ({
  reprocessados: 0, reconciliadas: 0, expirados: 0, abandonadas: 0, cancelados: 0, faturas: 0,
  remessas: 0, aprovadas: 0, recusadas: 0, erros: 0, pendentes: 0, suspensas: 0, falhas: 0,
});

export async function runBillingJob(options: JobOptions = {}): Promise<JobResult> {
  // Uma execução por vez, mesmo com mais de uma instância do servidor.
  const locked = await db.withLock("billing_job", options.waitSeconds ?? 0, () => runRecorded(options));
  if (!locked.acquired) {
    console.warn("[billing-job] já existe uma execução em andamento: esta foi ignorada");
    return { ran: false, reason: "LOCKED" };
  }
  return locked.result;
}

/** Já dentro da trava: confere se ainda precisa rodar (outra instância pode ter acabado de rodar) e registra. */
async function runRecorded(options: JobOptions): Promise<JobResult> {
  const { routine, unlessCompletedSince } = options;
  if (routine && unlessCompletedSince && (await hasCompletedSince(routine, unlessCompletedSince))) {
    return { ran: false, reason: "ALREADY_RAN" };
  }
  const origin = options.origin ?? "MANUAL";
  if (origin === "RECOVERY") console.warn(`[billing-job] ${routine ?? "completo"} não rodou no horário: executando agora`);

  const startedAt = options.now ?? new Date();
  const clock = Date.now();
  const runid = await startRun(routine, origin, startedAt);
  const summary = await new BillingJob(options).run();
  await finishRun(runid, new Date(startedAt.getTime() + Date.now() - clock), summary);
  return { ran: true, summary };
}

class BillingJob {
  private readonly routine?: RoutineName;
  private readonly now: Date;
  private readonly nowStr: string;
  private readonly today: string;
  private readonly engine: BillingEngine;
  private readonly webhooks: WebhookService;
  private readonly schedule = retryScheduleFromEnv();
  private readonly summary = emptySummary();

  constructor(options: JobOptions) {
    this.routine = options.routine;
    this.now = options.now ?? new Date();
    this.nowStr = toBillingDateTime(this.now);
    this.today = billingDate(this.now);
    this.engine = options.engine ?? billingEngine;
    this.webhooks = options.webhooks ?? webhookService;
  }

  async run(): Promise<JobSummary> {
    const steps: Array<[StepName, () => Promise<void>]> = [
      ["reprocessar webhooks", () => this.reprocessWebhooks()],
      ["reconciliar remessas", () => this.reconcileAttempts()],
      ["expirar trials", () => this.expireTrials()],
      ["faturas abandonadas", () => this.cancelAbandonedCheckouts()],
      ["efetivar cancelamentos", () => this.applyScheduledCancellations()],
      ["gerar renovações", () => this.generateRenewals()],
      ["cobrar renovações", () => this.chargeRenewals()],
      ["cancelar suspensões longas", () => this.cancelLongSuspensions()],
    ];
    const selected: readonly StepName[] | null = this.routine ? ROUTINES[this.routine] : null;
    for (const [name, step] of steps) {
      if (selected && !selected.includes(name)) continue;
      try {
        await step();
      } catch (err: any) {
        this.summary.falhas++;
        console.error(`[billing-job] etapa "${name}" falhou:`, err?.message ?? err);
      }
    }
    console.info(`[billing-job] ${this.routine ?? "completo"}: ${formatSummary(this.summary)}`);
    return this.summary;
  }

  private ago(ms: number): string {
    return toBillingDateTime(new Date(this.now.getTime() - ms));
  }

  /* 1 ---------------------------------------------------------------------- */

  private async reprocessWebhooks(): Promise<void> {
    // created_at usa o relógio do MySQL (DEFAULT CURRENT_TIMESTAMP): a idade é medida por ele também.
    const rows: any = await db.query(
      `SELECT eventid FROM billing_event
        WHERE processed_at IS NULL AND process_attempts < ? AND created_at < NOW() - INTERVAL 5 MINUTE
        ORDER BY created_at LIMIT 500`,
      [WEBHOOK_MAX_PROCESS_ATTEMPTS]
    );
    for (const row of rows) {
      const result = await this.webhooks.process(row.eventid).catch((err) => ({ status: "FAILED", error: err?.message }));
      if (result.status === "PROCESSED") this.summary.reprocessados++;
      else if (result.status === "FAILED") this.summary.falhas++;
    }
  }

  /* 2 ---------------------------------------------------------------------- */

  private async reconcileAttempts(): Promise<void> {
    const rows: any = await db.query(
      `SELECT attemptid, result FROM billing_attempt
        WHERE (result = 'PROCESSING' AND requested_at < ?)
           OR result = 'TIMEOUT'
           OR (result = 'PENDING_ANALYSIS' AND requested_at < ?)
        ORDER BY requested_at LIMIT 500`,
      [this.ago(10 * 60_000), this.ago(24 * 3600_000)]
    );
    for (const row of rows) {
      try {
        const result = await this.engine.reconcile(row.attemptid);
        if (result !== row.result) this.summary.reconciliadas++;
      } catch (err: any) {
        this.summary.falhas++;
        console.error(`[billing-job] reconciliação da remessa ${row.attemptid} falhou:`, err?.message ?? err);
      }
    }
  }

  /* 3 ---------------------------------------------------------------------- */

  private async expireTrials(): Promise<void> {
    const subs: any = await db.query(
      `SELECT subscriptionid, barbershopid FROM subscription WHERE status = 'trialing' AND trial_ends_at < ?`,
      [this.nowStr]
    );
    for (const s of subs) {
      const changed = await db.transaction(async (tx) => {
        if (!(await markExpired(tx, s.subscriptionid, this.nowStr))) return false;
        await tx.query(
          `UPDATE subscription_payment p SET p.status = 'CANCELED', p.cancel_reason = ?, p.canceled_at = ?, p.next_attempt_at = NULL
            WHERE p.subscriptionid = ? AND p.origin = 'CHECKOUT' AND p.status IN ('ISSUED', 'FAILED') AND ${NO_UNRESOLVED_ATTEMPT}`,
          [InvoiceCancelReason.TRIAL_EXPIRED, this.nowStr, s.subscriptionid]
        );
        return true;
      });
      if (changed) {
        this.summary.expirados++;
        invalidateSubscriptionCache(s.barbershopid);
      }
    }
  }

  /* 4 ---------------------------------------------------------------------- */

  private async cancelAbandonedCheckouts(): Promise<void> {
    const result: any = await db.query(
      `UPDATE subscription_payment p JOIN subscription s ON s.subscriptionid = p.subscriptionid
          SET p.status = 'CANCELED', p.cancel_reason = ?, p.canceled_at = ?, p.next_attempt_at = NULL
        WHERE p.origin = 'CHECKOUT' AND p.status IN ('ISSUED', 'FAILED') AND p.due_date < ?
          AND s.status <> 'comped' AND ${NO_UNRESOLVED_ATTEMPT}`,
      [InvoiceCancelReason.ABANDONED, this.nowStr, addDaysToDate(this.today, -7)]
    );
    this.summary.abandonadas += Number(result.affectedRows ?? 0);

    // Upgrade (card 13) cuja cobrança não foi processada (erro do Asaas resolvido na reconciliação): não fica
    // aberto bloqueando a renovação. 1 hora de folga para não pegar um upgrade sendo cobrado agora
    // (created_at segue o relógio do MySQL).
    const upgrades: any = await db.query(
      `UPDATE subscription_payment p
          SET p.status = 'CANCELED', p.cancel_reason = ?, p.canceled_at = ?, p.next_attempt_at = NULL
        WHERE p.origin = 'UPGRADE' AND p.status IN ('ISSUED', 'FAILED') AND p.created_at < NOW() - INTERVAL 1 HOUR
          AND ${NO_UNRESOLVED_ATTEMPT}`,
      [InvoiceCancelReason.UPGRADE_FAILED, this.nowStr]
    );
    this.summary.abandonadas += Number(upgrades.affectedRows ?? 0);
  }

  /* 5 ---------------------------------------------------------------------- */

  private async applyScheduledCancellations(): Promise<void> {
    const subs: any = await db.query(
      `SELECT subscriptionid, barbershopid FROM subscription
        WHERE status IN ('active', 'past_due') AND cancel_at_period_end = 1 AND current_period_end < ?`,
      [this.nowStr]
    );
    for (const s of subs) {
      await db.transaction((tx) => markCanceled(tx, s.subscriptionid, InvoiceCancelReason.SUBSCRIPTION_CANCELED, this.nowStr));
      this.summary.cancelados++;
      invalidateSubscriptionCache(s.barbershopid);
    }
  }

  /* 6 ---------------------------------------------------------------------- */

  private async generateRenewals(): Promise<void> {
    // Próximo vencimento = dia seguinte a current_period_end; vence hoje ou antes = período acabou antes de hoje.
    const subs: any = await db.query(
      `SELECT s.* FROM subscription s
        WHERE s.status = 'active' AND s.cancel_at_period_end = 0 AND s.current_period_end IS NOT NULL
          AND s.current_period_end < ? AND s.price IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM subscription_payment p WHERE p.subscriptionid = s.subscriptionid AND p.status IN ('ISSUED', 'FAILED'))`,
      [`${this.today} 00:00:00`]
    );
    for (const s of subs) {
      const start = addDaysToDate(String(s.current_period_end).slice(0, 10), 1);
      const cycle = (s.pending_cycle ?? s.cycle) as BillingCycleType;

      const existing: any = await db.query(
        `SELECT 1 FROM subscription_payment WHERE subscriptionid = ? AND period_start = ? AND status <> 'CANCELED' AND origin <> 'UPGRADE'`,
        [s.subscriptionid, renewalPeriodStart(start, cycle, s.billing_anchor_day)]
      );
      if (existing.length > 0) continue;

      try {
        await insertRenewalInvoice(db, {
          subscriptionid: s.subscriptionid,
          planid: s.pending_planid ?? s.planid,
          cycle,
          value: s.pending_price ?? s.price,
          dueDate: start,
          anchorDay: s.billing_anchor_day,
          nextAttemptAt: firstAttemptAt(start, this.schedule),
        });
        this.summary.faturas++;
      } catch (err: any) {
        if (err?.code !== "ER_DUP_ENTRY") throw err; // outra fatura em aberto apareceu no meio: pula
      }
    }
  }

  /* 7 ---------------------------------------------------------------------- */

  private async chargeRenewals(): Promise<void> {
    const invoices: any = await db.query(
      `SELECT p.paymentid, p.due_date, s.subscriptionid, s.barbershopid
         FROM subscription_payment p JOIN subscription s ON s.subscriptionid = p.subscriptionid
        WHERE p.origin = 'RENEWAL' AND p.status IN ('ISSUED', 'FAILED')
          AND p.next_attempt_at IS NOT NULL AND p.next_attempt_at <= ?
          AND s.status IN ('active', 'past_due')
        ORDER BY p.next_attempt_at LIMIT 1000`,
      [this.nowStr]
    );
    for (const inv of invoices) {
      try {
        await this.chargeOne(inv);
      } catch (err: any) {
        if (err instanceof BillingError && err.code === "PAYMENT_NOT_CONFIGURED") throw err; // nenhuma vai passar
        this.summary.falhas++;
        console.error(`[billing-job] cobrança da fatura ${inv.paymentid} falhou:`, err?.message ?? err);
      }
    }
  }

  private async chargeOne(inv: { paymentid: string; due_date: string; subscriptionid: string; barbershopid: string }): Promise<void> {
    let result: string;
    try {
      const outcome = await this.engine.charge(inv.paymentid, AttemptOrigin.SCHEDULED);
      result = outcome.result;
      this.summary.remessas++;
    } catch (err) {
      if (!(err instanceof BillingError)) throw err;
      if (err.code === "CHARGE_IN_PROGRESS" || err.code === "CHARGE_PENDING" || err.code === "INVOICE_NOT_OPEN") {
        this.summary.pendentes++;
        return;
      }
      if (err.code !== "NO_ACTIVE_CARD" && err.code !== "NO_PAYMENT_CUSTOMER") throw err;
      // Sem cartão para cobrar: conta como recusa (a fatura não foi paga por falta de dados de pagamento).
      await db.transaction(async (tx) => {
        await tx.query(`UPDATE subscription_payment SET status = 'FAILED' WHERE paymentid = ? AND status IN ('ISSUED', 'FAILED')`, [inv.paymentid]);
        await markPastDue(tx, inv.subscriptionid, this.nowStr);
      });
      result = AttemptResult.REFUSED;
    }

    const due = String(inv.due_date).slice(0, 10);
    const next = nextAttemptAfterRefusal(due, this.schedule, this.today);
    switch (result) {
      case AttemptResult.APPROVED:
        this.summary.aprovadas++;
        break;
      case AttemptResult.REFUSED:
        this.summary.recusadas++;
        if (next) await this.setNextAttempt(inv.paymentid, next);
        else await this.suspendForNonPayment(inv);
        break;
      case AttemptResult.ERROR:
        // Erro do meio de pagamento não consome tentativa: tenta de novo na próxima execução.
        // Mas o prazo vale: sem data no calendário depois de hoje, suspende (decisão do usuário, 13/12/2026).
        this.summary.erros++;
        if (next) await this.setNextAttempt(inv.paymentid, `${addDaysToDate(this.today, 1)} 00:00:00`);
        else await this.suspendForNonPayment(inv);
        break;
      default:
        // TIMEOUT / PENDING_ANALYSIS: a reconciliação (etapa 2) ou o webhook resolvem.
        this.summary.pendentes++;
    }
  }

  private async setNextAttempt(paymentid: string, at: string): Promise<void> {
    await db.query(`UPDATE subscription_payment SET next_attempt_at = ? WHERE paymentid = ? AND status IN ('ISSUED', 'FAILED')`, [at, paymentid]);
  }

  private async suspendForNonPayment(inv: { paymentid: string; subscriptionid: string; barbershopid: string }): Promise<void> {
    await db.transaction(async (tx) => {
      await tx.query(`UPDATE subscription_payment SET next_attempt_at = NULL WHERE paymentid = ?`, [inv.paymentid]);
      if (await suspend(tx, inv.subscriptionid, this.nowStr)) this.summary.suspensas++;
    });
    invalidateSubscriptionCache(inv.barbershopid);
  }

  /* 8 ---------------------------------------------------------------------- */

  private async cancelLongSuspensions(): Promise<void> {
    const limit = toBillingDateTime(new Date(this.now.getTime() - suspendedCancelDays() * 24 * 3600_000));
    const subs: any = await db.query(
      `SELECT s.subscriptionid, s.barbershopid FROM subscription s
        WHERE s.status = 'suspended' AND s.suspended_at < ?
          AND NOT EXISTS (SELECT 1 FROM subscription_payment p JOIN billing_attempt a ON a.paymentid = p.paymentid
                           WHERE p.subscriptionid = s.subscriptionid AND p.status IN ('ISSUED', 'FAILED') AND a.result IN ${UNRESOLVED_SQL})`,
      [limit]
    );
    for (const s of subs) {
      await db.transaction((tx) => markCanceled(tx, s.subscriptionid, InvoiceCancelReason.SUBSCRIPTION_CANCELED, this.nowStr));
      this.summary.cancelados++;
      invalidateSubscriptionCache(s.barbershopid);
    }
  }
}

