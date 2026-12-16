import type { AttemptOriginType, AttemptResultType } from "../Utils/InvoiceStatus";
import { UNRESOLVED_ATTEMPT_RESULTS } from "../Utils/InvoiceStatus";

/** JSON chega do mysql2 já como objeto; aceita também texto. */
const toJson = (value: any): unknown => {
    if (value === null || value === undefined) return null;
    if (typeof value === "string") {
        try { return JSON.parse(value); } catch { return value; }
    }
    return value;
};

/**
 * Remessa (tabela billing_attempt): uma comunicação com o meio de pagamento para cobrar uma fatura.
 * Nunca guarda token nem dado de cartão; só bandeira e 4 últimos dígitos.
 */
class BillingAttempt {
    // Também é o externalReference enviado ao Asaas
    private attemptid: string;
    private paymentid: string;
    private attempt_number: number;
    private origin: AttemptOriginType;
    private cardid: string;
    private card_brand: string | null;
    private card_last4: string | null;
    private value: number;
    private result: AttemptResultType;
    private http_status: number | null;
    private error_code: string | null;
    private error_message: string | null;
    private asaas_payment_id: string | null;
    private request_payload: unknown;
    private response_payload: unknown;
    private requested_at: string;
    private responded_at: string | null;
    private duration_ms: number | null;
    private resolved_by: "SYNC" | "WEBHOOK" | "RECONCILIATION" | null;

    constructor(body: any) {
        this.attemptid = body.attemptid;
        this.paymentid = body.paymentid;
        this.attempt_number = Number(body.attempt_number);
        this.origin = body.origin;
        this.cardid = body.cardid;
        this.card_brand = body.card_brand ?? null;
        this.card_last4 = body.card_last4 ?? null;
        this.value = Number(body.value);
        this.result = body.result;
        this.http_status = body.http_status === null || body.http_status === undefined ? null : Number(body.http_status);
        this.error_code = body.error_code ?? null;
        this.error_message = body.error_message ?? null;
        this.asaas_payment_id = body.asaas_payment_id ?? null;
        this.request_payload = toJson(body.request_payload);
        this.response_payload = toJson(body.response_payload);
        this.requested_at = body.requested_at;
        this.responded_at = body.responded_at ?? null;
        this.duration_ms = body.duration_ms === null || body.duration_ms === undefined ? null : Number(body.duration_ms);
        this.resolved_by = body.resolved_by ?? null;
    }

    getAttemptId() { return this.attemptid; }
    getPaymentId() { return this.paymentid; }
    getAttemptNumber() { return this.attempt_number; }
    getOrigin() { return this.origin; }
    getCardId() { return this.cardid; }
    getCardBrand() { return this.card_brand; }
    getCardLast4() { return this.card_last4; }
    getValue() { return this.value; }
    getResult() { return this.result; }
    getHttpStatus() { return this.http_status; }
    getErrorCode() { return this.error_code; }
    getErrorMessage() { return this.error_message; }
    getAsaasPaymentId() { return this.asaas_payment_id; }
    getRequestPayload() { return this.request_payload; }
    getResponsePayload() { return this.response_payload; }
    getRequestedAt() { return this.requested_at; }
    getRespondedAt() { return this.responded_at; }
    getDurationMs() { return this.duration_ms; }
    getResolvedBy() { return this.resolved_by; }

    /** Sem resposta definitiva (processando, em análise ou timeout): bloqueia nova cobrança da fatura. */
    isUnresolved() { return UNRESOLVED_ATTEMPT_RESULTS.has(this.result); }

    setResult(result: AttemptResultType) { this.result = result; }
    setHttpStatus(status: number | null) { this.http_status = status; }
    setErrorCode(code: string | null) { this.error_code = code; }
    setErrorMessage(message: string | null) { this.error_message = message; }
    setAsaasPaymentId(id: string | null) { this.asaas_payment_id = id; }
    setResponsePayload(payload: unknown) { this.response_payload = payload; }
    setRespondedAt(date: string | null) { this.responded_at = date; }
    setDurationMs(ms: number | null) { this.duration_ms = ms; }
    setResolvedBy(by: "SYNC" | "WEBHOOK" | "RECONCILIATION" | null) { this.resolved_by = by; }
}

export { BillingAttempt };
