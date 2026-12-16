import {
    AccessLevel,
    getAccessLevel,
    SubscriptionStatusType,
} from "../Utils/SubscriptionStatus";

type BillingCycle = "MONTHLY" | "YEARLY";

type CancelReason =
    | "PRICE"
    | "NOT_USING"
    | "CLOSED"
    | "MISSING_FEATURES"
    | "SWITCHED_SYSTEM"
    | "OTHER";

class Subscription {
    private subscriptionid: string;
    private barbershopid: string;
    private planid: string;
    private cycle: BillingCycle;
    // Valor contratado por ciclo (congelado; não acompanha reajustes do plano)
    private price: number | null;
    private status: SubscriptionStatusType;
    // 1º pagamento da história da barbearia; nunca é limpo (base do arrependimento)
    private first_paid_at: string | null;
    // 1º pagamento da assinatura ATUAL (muda na reassinatura); data da venda
    private sale_date: string | null;
    private trial_ends_at: string | null;
    private current_period_end: string | null;
    // Dia fixo de cobrança (1-31); nos meses sem esse dia, cobra no último dia
    private billing_anchor_day: number | null;
    private cancel_at_period_end: number;
    private canceled_at: string | null;
    private cancel_reason: CancelReason | null;
    private cancel_reason_detail: string | null;
    private past_due_since: string | null;
    private suspended_at: string | null;
    private pending_planid: string | null;
    private pending_cycle: BillingCycle | null;
    /** Preço da próxima fatura quando há troca agendada (card 13); `price` segue com o preço congelado atual. */
    private pending_price: number | null;
    private asaas_customer_id: string | null;

    constructor(body: any) {
        this.subscriptionid = body.subscriptionid;
        this.barbershopid = body.barbershopid;
        this.planid = body.planid;
        this.cycle = body.cycle ?? "MONTHLY";
        // DECIMAL chega do mysql2 como string
        this.price = body.price === null || body.price === undefined ? null : Number(body.price);
        this.status = body.status;
        this.first_paid_at = body.first_paid_at ?? null;
        this.sale_date = body.sale_date ?? null;
        this.trial_ends_at = body.trial_ends_at ?? null;
        this.current_period_end = body.current_period_end ?? null;
        this.billing_anchor_day =
            body.billing_anchor_day === null || body.billing_anchor_day === undefined ? null : Number(body.billing_anchor_day);
        this.cancel_at_period_end = Number(body.cancel_at_period_end ?? 0);
        this.canceled_at = body.canceled_at ?? null;
        this.cancel_reason = body.cancel_reason ?? null;
        this.cancel_reason_detail = body.cancel_reason_detail ?? null;
        this.past_due_since = body.past_due_since ?? null;
        this.suspended_at = body.suspended_at ?? null;
        this.pending_planid = body.pending_planid ?? null;
        this.pending_cycle = body.pending_cycle ?? null;
        this.pending_price = body.pending_price === null || body.pending_price === undefined ? null : Number(body.pending_price);
        this.asaas_customer_id = body.asaas_customer_id ?? null;
    }

    getSubscriptionId() { return this.subscriptionid; }
    getBarbershopId() { return this.barbershopid; }
    getPlanId() { return this.planid; }
    getCycle() { return this.cycle; }
    getPrice() { return this.price; }
    getStatus() { return this.status; }
    getFirstPaidAt() { return this.first_paid_at; }
    getSaleDate() { return this.sale_date; }
    getTrialEndsAt() { return this.trial_ends_at; }
    getCurrentPeriodEnd() { return this.current_period_end; }
    getBillingAnchorDay() { return this.billing_anchor_day; }
    getCancelAtPeriodEnd() { return this.cancel_at_period_end; }
    getCanceledAt() { return this.canceled_at; }
    getCancelReason() { return this.cancel_reason; }
    getCancelReasonDetail() { return this.cancel_reason_detail; }
    getPastDueSince() { return this.past_due_since; }
    getSuspendedAt() { return this.suspended_at; }
    getPendingPlanId() { return this.pending_planid; }
    getPendingCycle() { return this.pending_cycle; }
    getPendingPrice() { return this.pending_price; }
    hasPendingChange() { return this.pending_planid !== null || this.pending_cycle !== null; }
    getAsaasCustomerId() { return this.asaas_customer_id; }

    /** Nível de acesso da barbearia (full / read_only). */
    getAccessLevel(now?: string): AccessLevel {
        return getAccessLevel({ status: this.status, trial_ends_at: this.trial_ends_at }, now);
    }

    setSubscriptionId(id: string) { this.subscriptionid = id; }
    setBarbershopId(id: string) { this.barbershopid = id; }
    setPlanId(id: string) { this.planid = id; }
    setCycle(cycle: BillingCycle) { this.cycle = cycle; }
    setPrice(price: number | null) { this.price = price; }
    setStatus(status: SubscriptionStatusType) { this.status = status; }
    setFirstPaidAt(date: string | null) { this.first_paid_at = date; }
    setSaleDate(date: string | null) { this.sale_date = date; }
    setTrialEndsAt(date: string | null) { this.trial_ends_at = date; }
    setCurrentPeriodEnd(date: string | null) { this.current_period_end = date; }
    setBillingAnchorDay(day: number | null) { this.billing_anchor_day = day; }
    setCancelAtPeriodEnd(value: number) { this.cancel_at_period_end = value; }
    setCanceledAt(date: string | null) { this.canceled_at = date; }
    setCancelReason(reason: CancelReason | null) { this.cancel_reason = reason; }
    setCancelReasonDetail(detail: string | null) { this.cancel_reason_detail = detail; }
    setPastDueSince(date: string | null) { this.past_due_since = date; }
    setSuspendedAt(date: string | null) { this.suspended_at = date; }
    setPendingPlanId(id: string | null) { this.pending_planid = id; }
    setPendingCycle(cycle: BillingCycle | null) { this.pending_cycle = cycle; }
    setAsaasCustomerId(id: string | null) { this.asaas_customer_id = id; }
}

export { Subscription };
export type { BillingCycle, CancelReason };
