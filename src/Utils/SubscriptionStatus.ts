import { nowBillingDateTime, toBillingDateTime } from "./BillingDates";

export const SubscriptionStatus = {
  TRIALING: "trialing",
  ACTIVE: "active",
  PAST_DUE: "past_due",
  SUSPENDED: "suspended",
  CANCELED: "canceled",
  EXPIRED: "expired",
  COMPED: "comped",
} as const;

export type SubscriptionStatusType =
  (typeof SubscriptionStatus)[keyof typeof SubscriptionStatus];

/**
 * full: uso normal do sistema.
 * read_only: só leitura (GET); escritas bloqueadas e página pública fechada.
 */
export type AccessLevel = "full" | "read_only";

export type SubscriptionAccessInput = {
  status: string;
  trial_ends_at?: string | Date | null;
};

/**
 * Nível de acesso da barbearia a partir da assinatura.
 *
 * - full: `active`, `past_due` (carência), `comped` (cortesia) e `trialing` dentro do prazo.
 * - read_only: `trialing` vencido, `expired`, `suspended`, `canceled` e qualquer status desconhecido.
 *
 * `now` deve estar em "YYYY-MM-DD HH:MM:SS" no horário de Brasília (padrão: agora).
 */
export function getAccessLevel(
  sub: SubscriptionAccessInput | null | undefined,
  now: string = nowBillingDateTime()
): AccessLevel {
  if (!sub) return "read_only";

  switch (sub.status) {
    case SubscriptionStatus.ACTIVE:
    case SubscriptionStatus.PAST_DUE:
    case SubscriptionStatus.COMPED:
      return "full";

    case SubscriptionStatus.TRIALING: {
      if (!sub.trial_ends_at) return "read_only";
      const trialEndsAt =
        sub.trial_ends_at instanceof Date
          ? toBillingDateTime(sub.trial_ends_at)
          : sub.trial_ends_at;
      // Mesmo formato dos dois lados: a comparação de texto equivale à cronológica.
      return trialEndsAt >= now ? "full" : "read_only";
    }

    case SubscriptionStatus.SUSPENDED:
    case SubscriptionStatus.CANCELED:
    case SubscriptionStatus.EXPIRED:
    default:
      return "read_only";
  }
}

/** Atalho: a barbearia tem acesso completo ao sistema. */
export function hasAccess(
  sub: SubscriptionAccessInput | null | undefined,
  now?: string
): boolean {
  return getAccessLevel(sub, now) === "full";
}
