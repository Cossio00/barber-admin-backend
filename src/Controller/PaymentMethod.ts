import ApiResponse from "../Utils/apiResponse";
import { BillingError } from "../Service/BillingError";
import { paymentMethodService } from "../Service/PaymentMethodService";

/** IP de quem está na tela (sem o prefixo IPv6 de endereços IPv4). */
function clientIp(req: any): string {
  const ip = String(req.ip || req.socket?.remoteAddress || "");
  return ip.startsWith("::ffff:") ? ip.slice(7) : ip;
}

/** GET /billing/payment-method (card 11): dados de pagamento atuais, sem token. */
async function getPaymentMethod(req: any, res: any) {
  try {
    const data = await paymentMethodService.get(req.barbershopid);
    return res.status(200).json({ success: true, message: "Dados de pagamento", data });
  } catch (err: any) {
    console.error("Error fetching payment method:", err?.message ?? "erro desconhecido");
    return ApiResponse.error(res, "Erro ao buscar os dados de pagamento", "DB_SELECT_FAILED", 500);
  }
}

/** PUT /billing/payment-method (card 11): embarque de cartão. O corpo (dados de cartão) nunca é logado. */
async function updatePaymentMethod(req: any, res: any) {
  try {
    const body = req.body ?? {};
    const result = await paymentMethodService.update({
      barbershopid: req.barbershopid,
      userid: req.user?.userId,
      cpfCnpj: body.cpfCnpj,
      card: body.card,
      holder: body.holder,
      remoteIp: clientIp(req),
    });
    const message =
      result.charge?.result === "APPROVED" ? "Cartão atualizado e pagamento aprovado."
      : result.charge?.result === "REFUSED" ? "Cartão atualizado, mas o pagamento não foi aprovado."
      : "Dados de pagamento atualizados.";
    return ApiResponse.success(res, message, result);
  } catch (err: any) {
    if (err instanceof BillingError) return ApiResponse.error(res, err.message, err.code, err.httpStatus);
    console.error("Error updating payment method:", err?.message ?? "erro desconhecido");
    return ApiResponse.error(res, "Erro interno ao atualizar os dados de pagamento", "PAYMENT_METHOD_FAILED", 500);
  }
}

export { getPaymentMethod, updatePaymentMethod };
