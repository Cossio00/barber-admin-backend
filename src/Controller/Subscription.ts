import ApiResponse from "../Utils/apiResponse";
import { getSubscriptionDetails, listActivePlans } from "../Service/SubscriptionService";
import { BillingError } from "../Service/BillingError";
import { checkoutService, PaymentRefusedError } from "../Service/CheckoutService";
import { cancellationService, CancelResult } from "../Service/CancellationService";
import { formatBillingDate } from "../Utils/BillingDates";
import { planChangeService } from "../Service/PlanChangeService";
import { listInvoices } from "../Service/InvoiceHistoryService";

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

function handleBillingError(res: any, err: any, label: string, fallback: string, code: string) {
  if (err instanceof BillingError) return ApiResponse.error(res, err.message, err.code, err.httpStatus);
  console.error(label, err?.message ?? "erro desconhecido");
  return ApiResponse.error(res, fallback, code, 500);
}

/** GET /subscription/cancel-preview (card 12): o que acontece se cancelar agora. */
async function cancelPreview(req: any, res: any) {
  try {
    return ApiResponse.success(res, "Prévia do cancelamento", await cancellationService.preview(req.barbershopid));
  } catch (err: any) {
    return handleBillingError(res, err, "Error on cancel preview:", "Erro ao consultar o cancelamento", "CANCEL_PREVIEW_FAILED");
  }
}

function cancelMessage(result: CancelResult): string {
  if (result.type === "REFUND") {
    return result.status === "trialing"
      ? `Assinatura cancelada e pagamento estornado. Seu período de teste continua até ${formatBillingDate(result.trial_ends_at)}.`
      : "Assinatura cancelada e pagamento estornado.";
  }
  if (result.type === "IMMEDIATE") return "Assinatura cancelada.";
  return `Assinatura cancelada. Acesso mantido até ${formatBillingDate(result.current_period_end)}.`;
}

/** POST /subscription/cancel (card 12): `{ reason, reason_detail? }`. */
async function cancel(req: any, res: any) {
  try {
    const body = req.body ?? {};
    const result = await cancellationService.cancel(req.barbershopid, body.reason, body.reason_detail);
    return ApiResponse.success(res, cancelMessage(result), result);
  } catch (err: any) {
    return handleBillingError(res, err, "Error on subscription cancel:", "Erro interno ao cancelar a assinatura", "CANCEL_FAILED");
  }
}

/** POST /subscription/reactivate (card 12): desfaz o cancelamento agendado. */
async function reactivate(req: any, res: any) {
  try {
    const result = await cancellationService.reactivate(req.barbershopid);
    return ApiResponse.success(res, "Assinatura reativada. A renovação automática voltou a valer.", result);
  } catch (err: any) {
    return handleBillingError(res, err, "Error on subscription reactivate:", "Erro interno ao reativar a assinatura", "REACTIVATE_FAILED");
  }
}

/**
 * POST /subscription/change-plan (card 13): `{ planid, cycle }`.
 * 200 aplicado/agendado · 202 upgrade com pagamento em confirmação · 402 upgrade recusado.
 */
async function changePlan(req: any, res: any) {
  try {
    const body = req.body ?? {};
    const result = await planChangeService.changePlan({ barbershopid: req.barbershopid, planid: body.planid, cycle: body.cycle, remoteIp: clientIp(req) });
    const { message, ...data } = result;
    const pending = result.result === "PENDING_ANALYSIS" || result.result === "PROCESSING";
    return ApiResponse.success(res, message, data, pending ? 202 : 200);
  } catch (err: any) {
    if (err instanceof PaymentRefusedError) return ApiResponse.error(res, err.message, err.code, err.httpStatus, err.data);
    return handleBillingError(res, err, "Error on plan change:", "Erro interno ao trocar de plano", "CHANGE_PLAN_FAILED");
  }
}

/** GET /subscription/change-plan-preview?planid=&cycle= (card 15): o que a troca fará, sem gravar nada. */
async function changePlanPreview(req: any, res: any) {
  try {
    const data = await planChangeService.previewChange({ barbershopid: req.barbershopid, planid: req.query.planid, cycle: req.query.cycle });
    return ApiResponse.success(res, "Prévia da troca de plano", data);
  } catch (err: any) {
    return handleBillingError(res, err, "Error on plan change preview:", "Erro interno ao calcular a troca de plano", "CHANGE_PLAN_PREVIEW_FAILED");
  }
}

/** GET /subscription/invoices (card 13): faturas com as remessas. */
async function getInvoices(req: any, res: any) {
  try {
    return ApiResponse.success(res, "Faturas", await listInvoices(req.barbershopid));
  } catch (err: any) {
    console.error("Error listing invoices:", err?.message ?? "erro desconhecido");
    return ApiResponse.error(res, "Erro ao buscar as faturas", "DB_SELECT_FAILED", 500);
  }
}

export { getPlans, getSubscription, checkout, cancelPreview, cancel, reactivate, changePlan, changePlanPreview, getInvoices };
