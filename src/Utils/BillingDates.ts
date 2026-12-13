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

/* ------------------------------------------------------------------------- */
/* Período da fatura                                                         */
/* ------------------------------------------------------------------------- */

export type BillingCycleType = "MONTHLY" | "YEARLY";

export type BillingPeriod = {
  /** Início do período: "YYYY-MM-DD 00:00:00". */
  periodStart: string;
  /** Fim do período: dia anterior ao próximo vencimento, "YYYY-MM-DD 23:59:59". */
  periodEnd: string;
  /** Início do período seguinte (= próximo vencimento), "YYYY-MM-DD". */
  nextStart: string;
};

/** Último dia do mês (month de 1 a 12). */
function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Soma meses a uma data "YYYY-MM-DD" mantendo o dia de cobrança fixo (`anchorDay`).
 * Quando o mês não tem esse dia, usa o último dia do mês, e volta ao dia original
 * no mês seguinte que o tiver. Ex.: âncora 31 -> 31/01, 28/02, 31/03, 30/04.
 */
export function addMonthsAnchored(ymd: string, months: number, anchorDay: number): string {
  if (!Number.isInteger(anchorDay) || anchorDay < 1 || anchorDay > 31) {
    throw new RangeError(`Dia de cobrança inválido: ${anchorDay}`);
  }
  const [y, m] = ymd.split("-").map(Number);
  const total = (m - 1) + months;
  const year = y + Math.floor(total / 12);
  const month = ((total % 12) + 12) % 12 + 1;
  const day = Math.min(anchorDay, daysInMonth(year, month));
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Dia do mês de uma data "YYYY-MM-DD" (usado como dia de cobrança da assinatura). */
export function anchorDayOf(ymd: string): number {
  return Number(ymd.slice(8, 10));
}

/**
 * Período coberto por uma fatura que começa em `startYmd`, no ciclo informado.
 * O fim é sempre o dia anterior ao próximo vencimento, às 23:59:59 (horário de Brasília).
 */
export function computeBillingPeriod(
  startYmd: string,
  cycle: BillingCycleType,
  anchorDay: number = anchorDayOf(startYmd)
): BillingPeriod {
  const nextStart = addMonthsAnchored(startYmd, cycle === "YEARLY" ? 12 : 1, anchorDay);
  return {
    periodStart: `${startYmd} 00:00:00`,
    periodEnd: `${addDaysToDate(nextStart, -1)} 23:59:59`,
    nextStart,
  };
}

/**
 * Início do 1º período pago de quem assina agora.
 * Durante o trial, os dias restantes são mantidos: começa no dia seguinte ao fim do trial.
 * Sem trial vigente, começa hoje.
 */
export function firstPaidPeriodStart(
  trialEndsAt: string | null | undefined,
  isTrialing: boolean,
  now: string = nowBillingDateTime()
): string {
  if (isTrialing && trialEndsAt && trialEndsAt >= now) {
    return addDaysToDate(trialEndsAt.slice(0, 10), 1);
  }
  return now.slice(0, 10);
}

/** "YYYY-MM-DD[ HH:mm:ss]" → "dd/mm/yyyy" para mensagens. Vazio para null. */
export function formatBillingDate(value: string | null | undefined): string {
  if (!value) return "";
  const [y, m, d] = value.slice(0, 10).split("-");
  return `${d}/${m}/${y}`;
}
