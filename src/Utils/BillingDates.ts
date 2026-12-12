/**
 * Datas das regras de assinatura.
 *
 * Todas as datas de cobrança (trial, períodos, carência) são gravadas e comparadas
 * no horário de Brasília, no formato do MySQL ("YYYY-MM-DD HH:MM:SS"), independente
 * do fuso do servidor Node ou do MySQL. Como o pool usa `dateStrings: true`, as
 * colunas DATETIME já chegam nesse formato, e a comparação pode ser feita como texto.
 */

export const BILLING_TIMEZONE = "America/Sao_Paulo";

const formatter = new Intl.DateTimeFormat("sv-SE", {
  timeZone: BILLING_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

/** Converte um instante para "YYYY-MM-DD HH:MM:SS" no horário de Brasília. */
export function toBillingDateTime(date: Date): string {
  // sv-SE já produz "YYYY-MM-DD HH:MM:SS"
  return formatter.format(date);
}

/** Agora, em "YYYY-MM-DD HH:MM:SS" no horário de Brasília. */
export function nowBillingDateTime(): string {
  return toBillingDateTime(new Date());
}

/** Data ("YYYY-MM-DD") de um instante no horário de Brasília. */
export function billingDate(date: Date = new Date()): string {
  return toBillingDateTime(date).slice(0, 10);
}

/** Soma `days` dias a uma data "YYYY-MM-DD" (aritmética de calendário, sem fuso). */
export function addDaysToDate(ymd: string, days: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** Diferença em dias de calendário entre duas datas "YYYY-MM-DD" (to - from). */
export function diffInDays(fromYmd: string, toYmd: string): number {
  const toUtc = (ymd: string) => {
    const [y, m, d] = ymd.split("-").map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((toUtc(toYmd) - toUtc(fromYmd)) / 86_400_000);
}

const DEFAULT_TRIAL_DAYS = 14;

/** Dias de teste (TRIAL_DAYS no .env, inteiro >= 1; padrão 14). */
export function getTrialDays(): number {
  const value = Number(process.env.TRIAL_DAYS);
  return Number.isInteger(value) && value >= 1 ? value : DEFAULT_TRIAL_DAYS;
}

/**
 * Fim do trial: 23:59:59 do último dia, contando o dia do cadastro como o 1º.
 * Ex.: cadastro em 10/12 com 14 dias -> "YYYY-12-23 23:59:59".
 */
export function computeTrialEndsAt(from: Date = new Date(), days: number = getTrialDays()): string {
  return `${addDaysToDate(billingDate(from), days - 1)} 23:59:59`;
}

/**
 * Dias de teste restantes, contando o dia de hoje (14 no dia do cadastro, 1 no último dia).
 * 0 quando o trial já terminou ou não tem data.
 */
export function daysLeftInTrial(
  trialEndsAt: string | null | undefined,
  now: string = nowBillingDateTime()
): number {
  if (!trialEndsAt || trialEndsAt < now) return 0;
  return diffInDays(now.slice(0, 10), trialEndsAt.slice(0, 10)) + 1;
}
