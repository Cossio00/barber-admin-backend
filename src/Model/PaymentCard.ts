type PaymentCardStatus = "ACTIVE" | "REPLACED" | "REJECTED";

/** Titular do cartão (dados pessoais, LGPD: nunca vão para log). */
type CardHolder = {
    name: string | null;
    cpfCnpj: string | null;
    email: string | null;
    phone: string | null;
    postalCode: string | null;
    addressNumber: string | null;
};

/**
 * Dados de pagamento da barbearia (tabela payment_card): cartão tokenizado + titular.
 * Cada embarque de cartão é uma linha; no máximo uma ACTIVE por barbearia.
 * Número, validade e CVV nunca são guardados.
 */
class PaymentCard {
    private cardid: string;
    private barbershopid: string;
    private status: PaymentCardStatus;
    private asaas_card_token: string | null;
    private brand: string | null;
    private last4: string | null;
    // Nome impresso no cartão
    private holder_name: string | null;
    private holder: CardHolder;
    // IP de quem embarcou: o Asaas exige nas cobranças com token
    private remote_ip: string;
    private error_code: string | null;
    private error_message: string | null;
    private created_by: string;
    private created_at: string | null;
    private replaced_at: string | null;

    constructor(body: any) {
        this.cardid = body.cardid;
        this.barbershopid = body.barbershopid;
        this.status = body.status;
        this.asaas_card_token = body.asaas_card_token ?? null;
        this.brand = body.brand ?? null;
        this.last4 = body.last4 ?? null;
        this.holder_name = body.holder_name ?? null;
        this.holder = {
            name: body.holder_full_name ?? null,
            cpfCnpj: body.holder_cpf_cnpj ?? null,
            email: body.holder_email ?? null,
            phone: body.holder_phone ?? null,
            postalCode: body.holder_postal_code ?? null,
            addressNumber: body.holder_address_number ?? null,
        };
        this.remote_ip = body.remote_ip;
        this.error_code = body.error_code ?? null;
        this.error_message = body.error_message ?? null;
        this.created_by = body.created_by;
        this.created_at = body.created_at ?? null;
        this.replaced_at = body.replaced_at ?? null;
    }

    getCardId() { return this.cardid; }
    getBarbershopId() { return this.barbershopid; }
    getStatus() { return this.status; }
    getAsaasCardToken() { return this.asaas_card_token; }
    getBrand() { return this.brand; }
    getLast4() { return this.last4; }
    getHolderName() { return this.holder_name; }
    getHolder(): CardHolder { return { ...this.holder }; }
    getRemoteIp() { return this.remote_ip; }
    getErrorCode() { return this.error_code; }
    getErrorMessage() { return this.error_message; }
    getCreatedBy() { return this.created_by; }
    getCreatedAt() { return this.created_at; }
    getReplacedAt() { return this.replaced_at; }

    /** Cartão que as cobranças usam. */
    isActive() { return this.status === "ACTIVE"; }

    /** Visão pública (para a API): sem token e sem ids do Asaas. */
    toPublic() {
        return {
            brand: this.brand,
            last4: this.last4,
            holder_name: this.holder_name,
            holder: { ...this.holder },
            created_at: this.created_at,
        };
    }

    setStatus(status: PaymentCardStatus) { this.status = status; }
    setReplacedAt(date: string | null) { this.replaced_at = date; }
}

export { PaymentCard };
export type { PaymentCardStatus, CardHolder };
