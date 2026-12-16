import cron, { type ScheduledTask } from "node-cron";
import { BILLING_TIMEZONE } from "../Utils/BillingDates";
import type { RoutineName } from "./BillingJob";

/** Horários das rotinas de cobrança: só cálculo, sem agendar nada (o agendamento fica em scheduler.ts). */

export type ScheduledRoutine = { routine: RoutineName; env: string; defaultCron: string; waitSeconds: number };

/**
 * Horários em Brasília (decisão D27-d). As faturas saem às 00:30 e são cobradas às 03:00.
 * A cobrança espera até 30 min se o faturamento ainda estiver rodando, para não perder o dia.
 * A ordem importa: na recuperação, o faturamento vem antes da cobrança (card 20).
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

const MINUTE = 60_000;
/** Tarefas nunca iniciadas, usadas só para perguntar se um horário casa com a expressão. */
const matchers = new Map<string, { task: ScheduledTask; second: number }>();

function matcher(expression: string) {
  let found = matchers.get(expression);
  if (!found) {
    found = {
      task: cron.createTask(expression, () => undefined, { timezone: BILLING_TIMEZONE }),
      second: cron.parse(expression).second[0] ?? 0, // expressão de 6 campos pode ter segundos
    };
    matchers.set(expression, found);
  }
  return found;
}

/** Último horário da expressão entre `from` e `until` (inclusive), ou null se não houve nenhum. */
export function lastDueAt(expression: string, until: Date, from: Date): Date | null {
  const { task, second } = matcher(expression);
  let at = Math.floor(until.getTime() / MINUTE) * MINUTE + second * 1000;
  if (at > until.getTime()) at -= MINUTE;
  for (; at >= from.getTime(); at -= MINUTE) {
    const date = new Date(at);
    if (task.match(date)) return date;
  }
  return null;
}
