import ApiResponse from "../Utils/apiResponse";
import { getSubscriptionDetails, listActivePlans } from "../Service/SubscriptionService";
import { CheckoutError, checkoutService } from "../Service/CheckoutService";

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

async function checkout(req: any, res: any) {
  try {
    const result = await checkoutService.checkout({
      barbershopid: req.barbershopid,
      userid: req.user?.userId,
      planid: req.body?.planid,
      cycle: req.body?.cycle,
      cpfCnpj: req.body?.cpfCnpj,
    });
    return ApiResponse.success(res, "Assinatura criada. Conclua o pagamento.", result);
  } catch (err: any) {
    if (err instanceof CheckoutError) {
      return ApiResponse.error(res, err.message, err.code, err.httpStatus);
    }
    console.error("Error on subscription checkout:", err?.message ?? err);
    return ApiResponse.error(res, "Erro interno ao gerar a assinatura", "CHECKOUT_FAILED", 500);
  }
}

export { getPlans, getSubscription, checkout };
