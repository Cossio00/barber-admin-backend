import { Request, Response, NextFunction } from 'express';
import { getBarbershopAccess } from '../Service/SubscriptionService';

/**
 * Modo somente leitura por assinatura.
 *
 * Quem não tem acesso completo (trial vencido, expired, suspended, canceled) continua
 * lendo (GET), mas não grava nada: POST/PUT/PATCH/DELETE recebem 402.
 * A assinatura é da barbearia, então a regra vale igual para dono e barbeiros.
 * Nível de acesso, cache e invalidação ficam em Service/SubscriptionService.
 */

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function buildGuard(allowedInReadOnly: boolean) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { access, status } = await getBarbershopAccess((req as any).barbershopid);
      (req as any).subscriptionAccess = access;

      if (access === 'full' || allowedInReadOnly || READ_METHODS.has(req.method)) {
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
 * Rotas liberadas mesmo em somente leitura. Só registra req.subscriptionAccess; nunca bloqueia.
 * Usar apenas em:
 * - leituras feitas por POST (POST /service-agenda lista a agenda do dia);
 * - exceções de negócio: concluir/cancelar agendamento existente (PUT /service-status/:id)
 *   e fechar o mês (POST /closure).
 */
export const subscriptionGuardAllowReadOnly = buildGuard(true);
