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
