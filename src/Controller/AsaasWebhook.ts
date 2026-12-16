import { createHash, timingSafeEqual } from "crypto";
import ApiResponse from "../Utils/apiResponse";
import { webhookService } from "../Service/WebhookService";

/**
 * POST /webhooks/asaas (card 09): rota pública, autenticada pelo header `asaas-access-token`.
 * Responde 200 sempre que o evento foi gravado, mesmo se o processamento falhar (o agendador reprocessa),
 * para o Asaas não pausar a fila. O payload nunca é logado (tem dados pessoais).
 */

/** Comparação em tempo constante. Os hashes têm o mesmo tamanho, então o tamanho do token não vaza. */
function tokenMatches(received: unknown, expected: string): boolean {
  if (typeof received !== "string" || !received) return false;
  const a = createHash("sha256").update(received).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

let warnedNotConfigured = false;

async function asaasWebhook(req: any, res: any) {
  const expected = process.env.ASAAS_WEBHOOK_TOKEN ?? "";
  if (!expected) {
    if (!warnedNotConfigured) console.warn("[webhook] ASAAS_WEBHOOK_TOKEN não configurado: todos os eventos são recusados");
    warnedNotConfigured = true;
    return ApiResponse.error(res, "Não autorizado", "UNAUTHORIZED", 401);
  }
  if (!tokenMatches(req.headers["asaas-access-token"], expected)) {
    return ApiResponse.error(res, "Não autorizado", "UNAUTHORIZED", 401);
  }

  try {
    const result = await webhookService.receive(req.body ?? {});
    if (result.status === "INVALID") return ApiResponse.error(res, "Evento inválido", "INVALID_EVENT", 400);

    const id = String(req.body.id).slice(0, 80);
    const event = String(req.body.event).slice(0, 60);
    if (result.status === "FAILED") console.error(`[webhook] ${event} ${id} -> erro: ${result.error}`);
    else console.info(`[webhook] ${event} ${id} -> ${result.status === "PROCESSED" ? result.outcome : "DUPLICATE"}`);
    return res.status(200).json({ received: true });
  } catch (err: any) {
    // Nem gravar foi possível (ex.: banco fora): 500 para o Asaas reenviar depois.
    console.error("[webhook] falha ao gravar o evento:", err?.message ?? "erro desconhecido");
    return ApiResponse.error(res, "Erro ao registrar o evento", "WEBHOOK_FAILED", 500);
  }
}

export { asaasWebhook };
