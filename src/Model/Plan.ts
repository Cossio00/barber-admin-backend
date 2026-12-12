class Plan {
    private planid: string;
    private name: string;
    private description?: string | null;
    private max_barbers: number | null;
    private price_monthly: number;
    private price_yearly: number;
    private active: number;
    private sort_order: number;

    constructor(body: any) {
        this.planid = body.planid;
        this.name = body.name;
        this.description = body.description ?? null;
        // NULL = ilimitado. Conta todos os profissionais ativos, incluindo o dono.
        this.max_barbers = body.max_barbers ?? null;
        // DECIMAL chega do mysql2 como string
        this.price_monthly = Number(body.price_monthly);
        this.price_yearly = Number(body.price_yearly);
        this.active = body.active ?? 1;
        this.sort_order = body.sort_order ?? 0;
    }

    getPlanId() { return this.planid; }
    getName() { return this.name; }
    getDescription() { return this.description; }
    getMaxBarbers() { return this.max_barbers; }
    getPriceMonthly() { return this.price_monthly; }
    getPriceYearly() { return this.price_yearly; }
    getActive() { return this.active; }
    getSortOrder() { return this.sort_order; }

    /** Preço do plano no ciclo informado. */
    getPriceFor(cycle: "MONTHLY" | "YEARLY") {
        return cycle === "YEARLY" ? this.price_yearly : this.price_monthly;
    }

    /** true quando o plano não tem limite de profissionais. */
    isUnlimited() { return this.max_barbers === null; }

    setPlanId(id: string) { this.planid = id; }
    setName(name: string) { this.name = name; }
    setDescription(description: string | null) { this.description = description; }
    setMaxBarbers(max: number | null) { this.max_barbers = max; }
    setPriceMonthly(price: number) { this.price_monthly = price; }
    setPriceYearly(price: number) { this.price_yearly = price; }
    setActive(active: number) { this.active = active; }
    setSortOrder(order: number) { this.sort_order = order; }
}

export { Plan };
