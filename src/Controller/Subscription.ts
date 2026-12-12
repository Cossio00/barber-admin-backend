import ApiResponse from "../Utils/apiResponse";
import { getSubscriptionDetails, listActivePlans } from "../Service/SubscriptionService";
import { BillingError } from "../Service/BillingError";
import { checkoutService, PaymentRefusedError } from "../Service/CheckoutService";

async function getPlans(req: any, res: any) {
  try {
    const plans = (await listActivePlans()).map((plan) => ({
      planid: plan.getPlanId(),
      name: plan.getName(),
      description: plan.getDescription(),
      max_barbers: plan.getMaxBarbers(),
      price_monthly: plan.getPriceMonthly(),
      price_yearly: plan.getPriceYearly(),
    }));

    return ApiResponse.success(res, "Planos", plans);
  } catch (err: any) {
    console.error("Error fetching plans:", err);
    return ApiResponse.error(res, "Erro ao buscar os planos", "DB_SELECT_FAILED", 500);
  }
}

async function getSubscription(req: any, res: any) {
  try {
    const details = await getSubscriptionDetails(req.barbershopid);
    return ApiResponse.success(res, "Assinatura", details);
  } catch (err: any) {
    console.error("Error fetching subscription:", err);
    return ApiResponse.error(res, "Erro ao buscar a assinatura", "DB_SELECT_FAILED", 500);
  }
}

/** IP de quem está na tela (sem o prefixo IPv6 de endereços IPv4). Atrás de proxy, depende de `trust proxy`. */
function clientIp(req: any): string {
  const ip = String(req.ip || req.socket?.remoteAddress || "");
  return ip.startsWith("::ffff:") ? ip.slice(7) : ip;
}

/**
 * POST /subscription/checkout (card 08). O corpo pode ter dados de cartão: nunca é logado, nem em erro.
 * 200 aprovado · 202 em análise / em confirmação · 402 recusado.
 */
async function checkout(req: any, res: any) {
  try {
    const body = req.body ?? {};
    const result = await checkoutService.checkout({
      barbershopid: req.barbershopid,
      userid: req.user?.userId,
      planid: body.planid,
      cycle: body.cycle,
      cpfCnpj: body.cpfCnpj,
      card: body.card,
      holder: body.holder,
      remoteIp: clientIp(req),
    });
    const { message, ...data } = result;
    return ApiResponse.success(res, message, data, result.result === "APPROVED" ? 200 : 202);
  } catch (err: any) {
    if (err instanceof BillingError) {
      return ApiResponse.error(res, err.message, err.code, err.httpStatus, err instanceof PaymentRefusedError ? err.data : null);
    }
    console.error("Error on subscription checkout:", err?.message ?? "erro desconhecido");
    return ApiResponse.error(res, "Erro interno ao processar a assinatura", "CHECKOUT_FAILED", 500);
  }
}

export { getPlans, getSubscription, checkout };
