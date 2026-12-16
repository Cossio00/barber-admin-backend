import type { BillingCycle } from "./Subscription";
import type {
    InvoiceCancelReasonType,
    InvoiceOriginType,
    InvoiceStatusType,
} from "../Utils/InvoiceStatus";
import { isOpenInvoice } from "../Utils/InvoiceStatus";

/** DECIMAL chega do mysql2 como string. */
const toMoney = (value: any): number | null =>
    value === null || value === undefined ? null : Number(value);

/** Fatura da assinatura (tabela subscription_payment). */
class Invoice {
    private paymentid: string;
    private subscriptionid: string;
    private origin: InvoiceOriginType;
    private planid: string;
    private cycle: BillingCycle;
    // Preenchido só quando uma remessa é aprovada (o Asaas não persiste cobrança recusada)
    private asaas_payment_id: string | null;
    private value: number;
    private status: InvoiceStatusType;
    private asaas_status: string | null;
    // Data de cobrança (billing date)
    private due_date: string;
    private period_start: string;
    private period_end: string;
    private paid_at: string | null;
    // Valor bruto pago pelo cliente
    private paid_value: number | null;
    // Valor líquido, depois da taxa do Asaas
    private net_value: number | null;
    private refunded_value: number;
    private next_attempt_at: string | null;
    private canceled_at: string | null;
    private cancel_reason: InvoiceCancelReasonType | null;
    private receipt_url: string | null;

    constructor(body: any) {
        this.paymentid = body.paymentid;
        this.subscriptionid = body.subscriptionid;
        this.origin = body.origin;
        this.planid = body.planid;
        this.cycle = body.cycle;
        this.asaas_payment_id = body.asaas_payment_id ?? null;
        this.value = Number(body.value);
        this.status = body.status;
        this.asaas_status = body.asaas_status ?? null;
        this.due_date = body.due_date;
        this.period_start = body.period_start;
        this.period_end = body.period_end;
        this.paid_at = body.paid_at ?? null;
        this.paid_value = toMoney(body.paid_value);
        this.net_value = toMoney(body.net_value);
        this.refunded_value = toMoney(body.refunded_value) ?? 0;
        this.next_attempt_at = body.next_attempt_at ?? null;
        this.canceled_at = body.canceled_at ?? null;
        this.cancel_reason = body.cancel_reason ?? null;
        this.receipt_url = body.receipt_url ?? null;
    }

    getPaymentId() { return this.paymentid; }
    getSubscriptionId() { return this.subscriptionid; }
    getOrigin() { return this.origin; }
    getPlanId() { return this.planid; }
    getCycle() { return this.cycle; }
    getAsaasPaymentId() { return this.asaas_payment_id; }
    getValue() { return this.value; }
    getStatus() { return this.status; }
    getAsaasStatus() { return this.asaas_status; }
    getDueDate() { return this.due_date; }
    getPeriodStart() { return this.period_start; }
    getPeriodEnd() { return this.period_end; }
    getPaidAt() { return this.paid_at; }
    getPaidValue() { return this.paid_value; }
    getNetValue() { return this.net_value; }
    getRefundedValue() { return this.refunded_value; }
    getNextAttemptAt() { return this.next_attempt_at; }
    getCanceledAt() { return this.canceled_at; }
    getCancelReason() { return this.cancel_reason; }
    getReceiptUrl() { return this.receipt_url; }

    /** Fatura em aberto (emitida ou com erro de cobrança): ainda pode ser cobrada. */
    isOpen() { return isOpenInvoice(this.status); }

    /** Estorno parcial: a fatura continua paga, com parte do valor devolvida. */
    isPartiallyRefunded() { return this.refunded_value > 0 && this.status === "PAID"; }

    setPaymentId(id: string) { this.paymentid = id; }
    setSubscriptionId(id: string) { this.subscriptionid = id; }
    setOrigin(origin: InvoiceOriginType) { this.origin = origin; }
    setPlanId(id: string) { this.planid = id; }
    setCycle(cycle: BillingCycle) { this.cycle = cycle; }
    setAsaasPaymentId(id: string | null) { this.asaas_payment_id = id; }
    setValue(value: number) { this.value = value; }
    setStatus(status: InvoiceStatusType) { this.status = status; }
    setAsaasStatus(status: string | null) { this.asaas_status = status; }
    setDueDate(date: string) { this.due_date = date; }
    setPeriodStart(date: string) { this.period_start = date; }
    setPeriodEnd(date: string) { this.period_end = date; }
    setPaidAt(date: string | null) { this.paid_at = date; }
    setPaidValue(value: number | null) { this.paid_value = value; }
    setNetValue(value: number | null) { this.net_value = value; }
    setRefundedValue(value: number) { this.refunded_value = value; }
    setNextAttemptAt(date: string | null) { this.next_attempt_at = date; }
    setCanceledAt(date: string | null) { this.canceled_at = date; }
    setCancelReason(reason: InvoiceCancelReasonType | null) { this.cancel_reason = reason; }
    setReceiptUrl(url: string | null) { this.receipt_url = url; }
}

export { Invoice };
