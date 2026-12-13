import db from "../dbConfig/db";
import { paymentGateway, PaymentGateway } from "../Integration/Asaas";
import { PaymentCard } from "../Model/PaymentCard";
import { AttemptOrigin, AttemptResult } from "../Utils/InvoiceStatus";
import { BillingEngine, billingEngine } from "./BillingEngine";
import { BillingError } from "./BillingError";
import { CardInput, CardService, HolderInput, validateCardInput } from "./CardService";
import { getOrCreateSubscription } from "./SubscriptionService";

/**
 * Dados de pagamento da barbearia (card 11): consulta e embarque de cartão (primeiro cartão ou troca).
 *
 * O embarque não cobra nada, exceto quando há uma renovação em aberto que ficou sem pagar: aí cobra na hora
 * (remessa CARD_UPDATE), sem mexer no calendário de retentativas (card 10).
 */

export type UpdatePaymentMethodInput = {
  barbershopid: string;
  userid: string;
  cpfCnpj: unknown;
  card: CardInput | undefined;
  holder: HolderInput | undefined;
  remoteIp: string;
};

export type PublicPaymentMethod = ReturnType<PaymentCard["toPublic"]> & { cpf_cnpj: string | null; created_by: string | null };

export type ChargeSummary = { result: "APPROVED" | "REFUSED" | "PENDING_ANALYSIS" | "PROCESSING" | "ERROR"; message?: string };

export type UpdatePaymentMethodResult = {
  payment_method: PublicPaymentMethod;
  charge: ChargeSummary | null;
  status: string;
};

const PROCESSING_MESSAGE = "Estamos confirmando o pagamento. Atualize a página em alguns instantes.";

export class PaymentMethodService {
  private readonly cards: CardService;

  constructor(
    private readonly gateway: PaymentGateway = paymentGateway,
    private readonly engine: BillingEngine = billingEngine
  ) {
    this.cards = new CardService(gateway);
  }

  /** Dados de pagamento atuais, sem token nem ids do Asaas. null se ainda não houve embarque. */
  async get(barbershopid: string): Promise<PublicPaymentMethod | null> {
    const card = await this.cards.getActiveCard(barbershopid);
    return card ? this.toPublic(card) : null;
  }

  async update(input: UpdatePaymentMethodInput): Promise<UpdatePaymentMethodResult> {
    validateCardInput({ cpfCnpj: input.cpfCnpj, card: input.card, holder: input.holder }); // 400 sem chamar o Asaas
    if (!this.gateway.isConfigured()) {
      throw new BillingError(503, "PAYMENT_NOT_CONFIGURED", "Integração de pagamento não configurada.");
    }
    // Mesmo lock do checkout: embarque e checkout da mesma barbearia nunca rodam juntos.
    const locked = await db.withLock(`checkout:${input.barbershopid}`, 0, () => this.updateLocked(input));
    if (!locked.acquired) {
      throw new BillingError(409, "CHECKOUT_IN_PROGRESS", "Já existe uma operação de pagamento em andamento para esta barbearia. Aguarde alguns segundos.");
    }
    return locked.result;
  }

  private async updateLocked(input: UpdatePaymentMethodInput): Promise<UpdatePaymentMethodResult> {
    const card = await this.cards.saveCard(input); // comped 409, limite 429, recusa na tokenização 402
    const paymentMethod = await this.toPublic(card);

    const paymentid = await this.unpaidRenewal(input.barbershopid);
    let charge: ChargeSummary | null = null;
    if (paymentid) charge = await this.chargeNow(paymentid, input.remoteIp);

    const sub = await getOrCreateSubscription(input.barbershopid);
    return { payment_method: paymentMethod, charge, status: sub.getStatus() };
  }

  /**
   * Renovação em aberto que ficou sem pagar: fatura FAILED (recusada) ou qualquer renovação em aberto de uma
   * assinatura já em atraso/suspensa (ex.: suspensa por erro do Asaas, com a fatura ainda ISSUED).
   * Uma renovação ISSUED de assinatura em dia ainda vai ser cobrada pelo job no vencimento: não antecipa.
   * Fatura de checkout com erro não entra: o dono conclui pelo checkout.
   */
  private async unpaidRenewal(barbershopid: string): Promise<string | null> {
    const rows: any = await db.query(
      `SELECT p.paymentid FROM subscription_payment p JOIN subscription s ON s.subscriptionid = p.subscriptionid
        WHERE s.barbershopid = ? AND p.origin = 'RENEWAL' AND p.status IN ('ISSUED', 'FAILED')
          AND (p.status = 'FAILED' OR s.status IN ('past_due', 'suspended'))
          AND s.status <> 'comped'`,
      [barbershopid]
    );
    return rows[0]?.paymentid ?? null;
  }

  /** Cobra na hora. Uma recusa NÃO desfaz o embarque: o resultado volta para a tela mostrar. */
  private async chargeNow(paymentid: string, remoteIp: string): Promise<ChargeSummary> {
    try {
      const outcome = await this.engine.charge(paymentid, AttemptOrigin.CARD_UPDATE, { remoteIp });
      switch (outcome.result) {
        case AttemptResult.APPROVED:
          return { result: "APPROVED" };
        case AttemptResult.REFUSED:
          return { result: "REFUSED", message: outcome.message ?? undefined };
        case AttemptResult.PENDING_ANALYSIS:
          return { result: "PENDING_ANALYSIS", message: outcome.message ?? undefined };
        case AttemptResult.ERROR:
          return { result: "ERROR", message: outcome.message ?? undefined };
        default:
          return { result: "PROCESSING", message: PROCESSING_MESSAGE };
      }
    } catch (err) {
      // Uma cobrança desta fatura já está em andamento (job) ou aguardando resposta: o resultado vem depois.
      if (err instanceof BillingError && (err.code === "CHARGE_IN_PROGRESS" || err.code === "CHARGE_PENDING")) {
        return { result: "PROCESSING", message: PROCESSING_MESSAGE };
      }
      throw err;
    }
  }

  private async toPublic(card: PaymentCard): Promise<PublicPaymentMethod> {
    const rows: any = await db.query(
      `SELECT b.cpf_cnpj, u.username
         FROM payment_card c
         JOIN barbershop b ON b.barbershopid = c.barbershopid
         LEFT JOIN users u ON u.userid = c.created_by AND u.barbershopid = c.barbershopid
        WHERE c.cardid = ?`,
      [card.getCardId()]
    );
    return { ...card.toPublic(), cpf_cnpj: rows[0]?.cpf_cnpj ?? null, created_by: rows[0]?.username ?? null };
  }
}

export const paymentMethodService = new PaymentMethodService();
