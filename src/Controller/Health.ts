import { billingHealth } from "../Service/JobHealthService";
import ApiResponse from "../Utils/apiResponse";
import { tokenMatches } from "../Utils/SecretToken";

/**
 * GET /health/billing (card 20): consultada por um monitor externo, com o header `x-monitor-token`.
 * 200 se as rotinas de cobrança rodaram sem falhas; 503 se alguma atrasou ou falhou, ou se o banco não responde.
 */
async function getBillingHealth(req: any, res: any) {
  if (!tokenMatches(req.headers["x-monitor-token"], process.env.MONITOR_TOKEN)) {
    return ApiResponse.error(res, "Não autorizado", "UNAUTHORIZED", 401);
  }
  try {
    const { healthy, routines } = await billingHealth();
    if (healthy) return ApiResponse.success(res, "Rotinas de cobrança em dia", { routines });
    return ApiResponse.error(res, "Rotina de cobrança atrasada ou com falhas", "BILLING_JOB_UNHEALTHY", 503, { routines });
  } catch (err: any) {
    console.error("[health] consulta das rotinas falhou:", err?.message ?? err);
    return ApiResponse.error(res, "Não foi possível consultar as rotinas", "HEALTH_CHECK_FAILED", 503);
  }
}

export { getBillingHealth };
