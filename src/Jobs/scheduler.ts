import cron from "node-cron";
import { BILLING_TIMEZONE } from "../Utils/BillingDates";
import { retryScheduleFromEnv } from "../Utils/RetrySchedule";
import { runBillingJob } from "./BillingJob";

export const DEFAULT_BILLING_JOB_CRON = "0 8 * * *"; // 08:00 de Brasília: a cobrança cai em horário comercial

/** Expressão do .env; inválida (ou ausente) usa o padrão, com aviso quando inválida. */
export function billingJobCron(): string {
  const raw = process.env.BILLING_JOB_CRON?.trim();
  if (!raw) return DEFAULT_BILLING_JOB_CRON;
  if (cron.validate(raw)) return raw;
  console.warn(`[billing-job] BILLING_JOB_CRON inválido ("${raw}"): usando o padrão ${DEFAULT_BILLING_JOB_CRON}`);
  return DEFAULT_BILLING_JOB_CRON;
}

/**
 * Agenda o job diário junto com o servidor (card 10). Desligável por BILLING_JOB_ENABLED=false, para quem
 * prefere um agendador externo chamando `npm run billing:job`. Devolve a tarefa, ou null se desligado.
 */
export function startBillingScheduler() {
  retryScheduleFromEnv(); // avisa já na subida se o calendário de retentativas for inválido
  if (process.env.BILLING_JOB_ENABLED === "false") {
    console.info("[billing-job] agendamento desligado (BILLING_JOB_ENABLED=false)");
    return null;
  }
  const expression = billingJobCron();
  const task = cron.schedule(
    expression,
    async () => {
      try {
        await runBillingJob();
      } catch (err: any) {
        console.error("[billing-job] execução falhou:", err?.message ?? err);
      }
    },
    { timezone: BILLING_TIMEZONE, name: "billing-job", noOverlap: true }
  );
  console.info(`[billing-job] agendado: "${expression}" (${BILLING_TIMEZONE})`);
  return task;
}
