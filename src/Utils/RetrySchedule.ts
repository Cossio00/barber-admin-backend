import { addDaysToDate } from "./BillingDates";

/**
 * Calendário de retentativas das renovações (card 10).
 *
 * `BILLING_RETRY_SCHEDULE` lista, em dias depois do vencimento, quando cada remessa automática acontece.
 * A quantidade de tentativas é o tamanho da lista. Padrão `0,1,2,3,4,5,6`: 7 tentativas, uma por dia.
 */

export const DEFAULT_RETRY_SCHEDULE: readonly number[] = [0, 1, 2, 3, 4, 5, 6];

/** Lista válida: inteiros ≥ 0, em ordem crescente, sem repetição. Senão, null. */
export function parseRetrySchedule(raw: string | undefined | null): number[] | null {
  if (raw === undefined || raw === null || raw.trim() === "") return null;
  const parts = raw.split(",").map((p) => p.trim());
  if (parts.some((p) => !/^\d+$/.test(p))) return null;
  const days = parts.map(Number);
  for (let i = 1; i < days.length; i++) if (days[i] <= days[i - 1]) return null;
  return days;
}

let warned = false;

/** Calendário do .env; inválido (ou ausente) usa o padrão, com aviso no log quando inválido. */
export function retryScheduleFromEnv(): number[] {
  const raw = process.env.BILLING_RETRY_SCHEDULE;
  const parsed = parseRetrySchedule(raw);
  if (parsed) return parsed;
  if (raw !== undefined && raw.trim() !== "" && !warned) {
    console.warn(`[billing] BILLING_RETRY_SCHEDULE inválido ("${raw}"): usando o padrão ${DEFAULT_RETRY_SCHEDULE.join(",")}`);
    warned = true;
  }
  return [...DEFAULT_RETRY_SCHEDULE];
}

/** Para testes: permite avisar de novo. */
export function resetRetryScheduleWarning(): void {
  warned = false;
}

const DEFAULT_SUSPENDED_CANCEL_DAYS = 30;

/** Dias suspensa até o job cancelar a assinatura (`BILLING_SUSPENDED_CANCEL_DAYS`, padrão 30). */
export function suspendedCancelDays(): number {
  const value = Number(process.env.BILLING_SUSPENDED_CANCEL_DAYS);
  return Number.isInteger(value) && value >= 1 ? value : DEFAULT_SUSPENDED_CANCEL_DAYS;
}

const atMidnight = (ymd: string) => `${ymd} 00:00:00`;

/** Data da 1ª remessa de uma fatura com vencimento `dueYmd`. */
export function firstAttemptAt(dueYmd: string, schedule: readonly number[]): string {
  return atMidnight(addDaysToDate(dueYmd, schedule[0]));
}

/** Último dia do calendário (vencimento + último item): passado ele sem pagamento, a assinatura é suspensa. */
export function lastAttemptDay(dueYmd: string, schedule: readonly number[]): string {
  return addDaysToDate(dueYmd, schedule[schedule.length - 1]);
}

/**
 * Próxima remessa depois de uma RECUSA em `todayYmd`: a primeira data do calendário depois de hoje.
 * null = calendário esgotado (suspender).
 */
export function nextAttemptAfterRefusal(dueYmd: string, schedule: readonly number[], todayYmd: string): string | null {
  for (const days of schedule) {
    const day = addDaysToDate(dueYmd, days);
    if (day > todayYmd) return atMidnight(day);
  }
  return null;
}
