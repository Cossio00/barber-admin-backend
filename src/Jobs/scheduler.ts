import cron from "node-cron";
import { BILLING_TIMEZONE } from "../Utils/BillingDates";
import { retryScheduleFromEnv } from "../Utils/RetrySchedule";
import { RoutineName, runBillingJob } from "./BillingJob";

type ScheduledRoutine = { routine: RoutineName; env: string; defaultCron: string; waitSeconds: number };

/**
 * Horários das rotinas, em Brasília (decisão D27-d). As faturas saem às 00:30 e são cobradas às 03:00.
 * A cobrança espera até 30 min se o faturamento ainda estiver rodando, para não perder o dia.
 */
export const SCHEDULED_ROUTINES: readonly ScheduledRoutine[] = [
  { routine: "faturamento", env: "BILLING_INVOICE_JOB_CRON", defaultCron: "30 0 * * *", waitSeconds: 0 },
  { routine: "cobranca", env: "BILLING_CHARGE_JOB_CRON", defaultCron: "0 3 * * *", waitSeconds: 1800 },
];

/** Expressão do .env; inválida (ou ausente) usa o padrão, com aviso quando inválida. */
export function routineCron({ env, defaultCron }: Pick<ScheduledRoutine, "env" | "defaultCron">): string {
  const raw = process.env[env]?.trim();
  if (!raw) return defaultCron;
  if (cron.validate(raw)) return raw;
  console.warn(`[billing-job] ${env} inválido ("${raw}"): usando o padrão ${defaultCron}`);
  return defaultCron;
}

/**
 * Agenda as rotinas diárias junto com o servidor (card 10). Desligável por BILLING_JOB_ENABLED=false, para quem
 * prefere um agendador externo chamando `npm run billing:job`. Devolve as tarefas (vazio se desligado).
 */
export function startBillingScheduler() {
  retryScheduleFromEnv(); // avisa já na subida se o calendário de retentativas for inválido
  if (process.env.BILLING_JOB_ENABLED === "false") {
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
          await runBillingJob({ routine, waitSeconds });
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
