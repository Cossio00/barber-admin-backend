import cron from "node-cron";
import { billingDate, BILLING_TIMEZONE, toBillingDateTime } from "../Utils/BillingDates";
import { hasCompletedSince, hasRecentUnansweredCharge, lastCompletedRun } from "../Service/JobRunService";
import { retryScheduleFromEnv } from "../Utils/RetrySchedule";
import { JobOptions, runBillingJob } from "./BillingJob";
import { lastDueAt, routineCron, SCHEDULED_ROUTINES } from "./schedule";

/** Minuto 15: longe dos horários padrão das rotinas (00:30 e 03:00). */
const RECOVERY_CRON = "15 * * * *";

const isDisabled = () => process.env.BILLING_JOB_ENABLED === "false";

/**
 * Agenda as rotinas diárias junto com o servidor (card 10). Desligável por BILLING_JOB_ENABLED=false, para quem
 * prefere um agendador externo chamando `npm run billing:job`. Devolve as tarefas (vazio se desligado).
 */
export function startBillingScheduler() {
  retryScheduleFromEnv(); // avisa já na subida se o calendário de retentativas for inválido
  if (isDisabled()) {
    console.info("[billing-job] agendamento desligado (BILLING_JOB_ENABLED=false)");
    return [];
  }
  if (process.env.BILLING_JOB_CRON) {
    console.warn("[billing-job] BILLING_JOB_CRON não é mais usado: defina BILLING_INVOICE_JOB_CRON e BILLING_CHARGE_JOB_CRON");
  }
  return SCHEDULED_ROUTINES.map((scheduled) => {
    const { routine, waitSeconds } = scheduled;
    const expression = routineCron(scheduled);
    const task = cron.schedule(
      expression,
      async () => {
        try {
          await runBillingJob({ routine, waitSeconds, origin: "SCHEDULED" });
        } catch (err: any) {
          console.error(`[billing-job] execução da rotina "${routine}" falhou:`, err?.message ?? err);
        }
      },
      { timezone: BILLING_TIMEZONE, name: `billing-${routine}`, noOverlap: true }
    );
    console.info(`[billing-job] ${routine} agendado: "${expression}" (${BILLING_TIMEZONE})`);
    return task;
  });
}

/** Procura rotina perdida agora e a cada hora (card 20). Segue o BILLING_JOB_ENABLED. */
export function startMissedRoutineRecovery() {
  if (isDisabled()) return null;
  void recoverMissedRoutines();
  return cron.schedule(RECOVERY_CRON, () => recoverMissedRoutines(), {
    timezone: BILLING_TIMEZONE, name: "billing-recovery", noOverlap: true,
  });
}

/** Folga para o Asaas mostrar uma cobrança interrompida (a mesma da reconciliação de PROCESSING no BillingJob). */
const UNANSWERED_GRACE_MS = 10 * 60_000;

/**
 * Roda as rotinas cujo horário de hoje já passou e que não foram concluídas desde então, na ordem do dia.
 * Só o dia atual: as datas das tentativas são por dia, então uma rotina de ontem é coberta pela de hoje.
 * Nunca lança: o que falhar ou for adiado aqui é tentado de novo na próxima verificação.
 */
export async function recoverMissedRoutines(options: Pick<JobOptions, "now" | "engine" | "webhooks"> = {}): Promise<void> {
  const now = options.now ?? new Date();
  const yesterday = new Date(now.getTime() - 24 * 3600_000);
  for (const scheduled of SCHEDULED_ROUTINES) {
    const { routine } = scheduled;
    const due = lastDueAt(routineCron(scheduled), now, yesterday);
    if (!due || billingDate(due) !== billingDate(now)) continue; // o horário de hoje ainda não passou
    try {
      let since = toBillingDateTime(due);
      if (routine === "cobranca") {
        // Faturamento refeito depois da cobrança do dia: ela não viu as faturas novas e precisa rodar de novo.
        const invoicing = await lastCompletedRun("faturamento");
        if (invoicing?.origin === "RECOVERY" && invoicing.startedAt > since) since = invoicing.startedAt;
        if (await hasCompletedSince(routine, since)) continue;
        if (await hasRecentUnansweredCharge(toBillingDateTime(new Date(now.getTime() - UNANSWERED_GRACE_MS)))) {
          console.warn("[billing-job] cobranca não recuperada agora: há cobrança recente sem resposta. Nova verificação em até 1 hora");
          return;
        }
      }
      const result = await runBillingJob({ ...options, routine, origin: "RECOVERY", unlessCompletedSince: since });
      if (!result.ran && result.reason === "LOCKED") return; // outra execução em andamento: a próxima verificação confere
    } catch (err: any) {
      // Cobrar sem ter faturado marcaria a cobrança do dia como feita: para aqui.
      console.error(`[billing-job] recuperação da rotina "${routine}" falhou:`, err?.message ?? err);
      return;
    }
  }
}
