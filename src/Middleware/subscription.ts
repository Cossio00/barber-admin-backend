import { Request, Response, NextFunction } from 'express';
import { getOrCreateSubscription } from '../Controller/Subscription';
import { AccessLevel, getAccessLevel } from '../Utils/SubscriptionStatus';

/**
 * Modo somente leitura por assinatura.
 *
 * Quem não tem acesso completo (trial vencido, expired, suspended, canceled) continua
 * lendo (GET), mas não grava nada: POST/PUT/PATCH/DELETE recebem 402.
 * A assinatura é da barbearia, então a regra vale igual para dono e barbeiros.
 */

const CACHE_TTL_MS = 60_000;

type CachedSubscription = {
  status: string;
  trial_ends_at: string | null;
  expiresAt: number;
};

// Guarda status e fim do trial, não o nível: o nível é recalculado a cada requisição,
// para um trial que vence no meio do minuto valer na hora.
const cache = new Map<string, CachedSubscription>();

/** Descarta o cache da barbearia. Chamar sempre que a assinatura mudar (webhook, job, cancelamento, troca de plano). */
export function invalidateSubscriptionCache(barbershopid: string): void {
  cache.delete(barbershopid);
}

/** Nível de acesso da barbearia, com cache de até 60 s. Barbearia sem assinatura (legado) recebe o trial na hora. */
export async function getBarbershopAccess(barbershopid: string): Promise<{ access: AccessLevel; status: string }> {
  let entry = cache.get(barbershopid);

  if (!entry || entry.expiresAt <= Date.now()) {
    const sub = await getOrCreateSubscription(barbershopid);
    entry = {
      status: sub.getStatus(),
      trial_ends_at: sub.getTrialEndsAt(),
      expiresAt: Date.now() + CACHE_TTL_MS,
    };
    cache.set(barbershopid, entry);
  }

  return {
    access: getAccessLevel({ status: entry.status, trial_ends_at: entry.trial_ends_at }),
    status: entry.status,
  };
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function buildGuard(allowWritesInReadOnly: boolean) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const barbershopid = (req as any).barbershopid;

    try {
      const { access, status } = await getBarbershopAccess(barbershopid);
      (req as any).subscriptionAccess = access;

      if (access === 'full' || allowWritesInReadOnly || READ_METHODS.has(req.method)) {
        return next();
      }

      // A mensagem não pode conter "token": o interceptor do frontend desloga quando encontra essa palavra.
      return res.status(402).json({
        success: false,
        message: 'Assinatura inativa. O sistema está em modo somente leitura até a regularização.',
        error: 'SUBSCRIPTION_INACTIVE',
        status,
      });
    } catch (err: any) {
      console.error('Error checking subscription access:', err);
      return res.status(500).json({
        success: false,
        message: 'Erro ao verificar a assinatura',
        error: 'SUBSCRIPTION_CHECK_FAILED',
      });
    }
  };
}

/** Guard das rotas privadas: em somente leitura, só leituras passam. Usar depois de tenantMiddleware. */
export const subscriptionGuard = buildGuard(false);

/**
 * Para rotas que são leitura mas usam POST (ex.: POST /service-agenda, que lista a agenda do dia).
 * Só registra req.subscriptionAccess; nunca bloqueia.
 */
export const subscriptionGuardAllowRead = buildGuard(true);
