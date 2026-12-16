import { randomUUID } from "crypto";
import db, { TransactionClient } from "../dbConfig/db";
import { paymentGateway, PaymentGateway } from "../Integration/Asaas";
import { Invoice } from "../Model/Invoice";
import { PaymentCard } from "../Model/PaymentCard";
import { Plan } from "../Model/Plan";
import { Subscription } from "../Model/Subscription";
import { BillingCycleType, billingDate, computeBillingPeriod, firstPaidPeriodStart, nowBillingDateTime } from "../Utils/BillingDates";
import { AttemptOrigin, AttemptResult, InvoiceCancelReason, InvoiceOrigin, InvoiceStatus, UNRESOLVED_ATTEMPT_RESULTS } from "../Utils/InvoiceStatus";
import { SubscriptionStatus } from "../Utils/SubscriptionStatus";
import { BillingEngine, billingEngine } from "./BillingEngine";
import { BillingError } from "./BillingError";
import { CardInput, CardService, HolderInput, validateCardInput } from "./CardService";
import { countActiveProfessionals, getOrCreateSubscription, invalidateSubscriptionCache } from "./SubscriptionService";

/**
 * Checkout da assinatura (card 08): cobra o 1º período na hora, no cartão dos dados de pagamento.
 *
 * Fluxo: valida → lock da barbearia → regras → embarque do cartão (se veio no corpo) → fatura do 1º período
 * (cria ou reaproveita) → BillingEngine.charge (origem CHECKOUT). O motor grava a remessa e, aprovada,
 * marca a fatura como paga e ativa a assinatura na mesma transação.
 *
 * Número, validade e CVV só existem em memória até a tokenização (CardService).
 */

export type CheckoutInput = {
  barbershopid: string;
  userid: string;
  planid: unknown;
  cycle: unknown;
  /** Só com o embarque junto: CPF/CNPJ da barbearia (pagador). */
  cpfCnpj?: unknown;
  card?: CardInput;
  holder?: HolderInput;
  /** IP de quem está na tela, enviado ao Asaas na tokenização e na cobrança. */
  remoteIp: string;
};

/** Resultado para a tela. PROCESSING = o Asaas não respondeu a tempo; a confirmação vem depois. */
export type CheckoutResultType = "APPROVED" | "PENDING_ANALYSIS" | "PROCESSING";

export type CheckoutResult = {
  result: CheckoutResultType;
  message: string;
  status: string;
  current_period_end?: string | null;
  card?: { brand: string | null; last4: string | null };
};

/** Recusa da cobrança: 402 com `data.result = REFUSED`. */
export class PaymentRefusedError extends BillingError {
  readonly data = { result: "REFUSED" };
  constructor(message: string) {
    super(402, "PAYMENT_REFUSED", message);
    this.name = "PaymentRefusedError";
  }
}

const CYCLES: BillingCycleType[] = ["MONTHLY", "YEARLY"];
/** Status que ainda têm uma assinatura vigente: o caminho é a troca de plano (card 13). */
const ALREADY_SUBSCRIBED = new Set<string>([SubscriptionStatus.ACTIVE, SubscriptionStatus.PAST_DUE]);
const UNRESOLVED = [...UNRESOLVED_ATTEMPT_RESULTS];

const MESSAGES = {
  APPROVED: "Pagamento aprovado. Assinatura ativa.",
  PENDING_ANALYSIS: "Pagamento em análise. Você receberá a confirmação por e-mail: confira seu e-mail.",
  PROCESSING: "Estamos confirmando seu pagamento. Atualize a página em alguns instantes.",
  ERROR: "Não foi possível processar o pagamento agora. Tente novamente em instantes.",
  PENDING_INVOICE: "Já existe um pagamento sendo confirmado. Aguarde alguns instantes e atualize a página.",
};

type ValidInput = { plan: Plan; cycle: BillingCycleType; withCard: boolean };

export class CheckoutService {
  private readonly cards: CardService;

  constructor(
    private readonly gateway: PaymentGateway = paymentGateway,
    private readonly engine: BillingEngine = billingEngine
  ) {
    this.cards = new CardService(gateway);
  }

  async checkout(input: CheckoutInput): Promise<CheckoutResult> {
    const valid = await this.validate(input);
    if (!this.gateway.isConfigured()) {
      throw new BillingError(503, "PAYMENT_NOT_CONFIGURED", "Integração de pagamento não configurada.");
    }

    // Uma barbearia, um checkout por vez: impede duas faturas/cobranças por clique duplo.
    const locked = await db.withLock(`checkout:${input.barbershopid}`, 0, () => this.run(input, valid));
    if (!locked.acquired) {
      throw new BillingError(409, "CHECKOUT_IN_PROGRESS", "Já existe um checkout em andamento para esta barbearia. Aguarde alguns segundos.");
    }
    return locked.result;
  }

  /* ----------------------------------------------------------------------- */
  /* Validações (antes de qualquer chamada ao Asaas)                         */
  /* ----------------------------------------------------------------------- */

  private async validate(input: CheckoutInput): Promise<ValidInput> {
    if (typeof input.cycle !== "string" || !CYCLES.includes(input.cycle as BillingCycleType)) {
      throw new BillingError(400, "INVALID_CYCLE", "Ciclo inválido. Use MONTHLY ou YEARLY.");
    }
    if (typeof input.planid !== "string" || !input.planid) {
      throw new BillingError(400, "INVALID_PLAN", "Plano inválido.");
    }

    // Embarque junto: qualquer dado de cartão no corpo exige o conjunto completo (cartão, titular e CPF/CNPJ).
    const withCard = input.card !== undefined || input.holder !== undefined;
    if (withCard) validateCardInput({ cpfCnpj: input.cpfCnpj, card: input.card, holder: input.holder });

    const rows: any = await db.query(`SELECT * FROM plan WHERE planid = ? AND active = 1`, [input.planid]);
    if (rows.length === 0) {
      throw new BillingError(400, "INVALID_PLAN", "Plano inválido ou indisponível.");
    }
    return { plan: new Plan(rows[0]), cycle: input.cycle as BillingCycleType, withCard };
  }

  private async assertCanCheckout(sub: Subscription, plan: Plan, barbershopid: string): Promise<void> {
    if (sub.getStatus() === SubscriptionStatus.COMPED) {
      throw new BillingError(409, "COMPED_ACCOUNT", "Conta cortesia não precisa de assinatura.");
    }
    if (ALREADY_SUBSCRIBED.has(sub.getStatus())) {
      throw new BillingError(409, "ALREADY_SUBSCRIBED", "Barbearia já possui assinatura ativa. Use troca de plano.");
    }

    const maxBarbers = plan.getMaxBarbers();
    if (maxBarbers !== null) {
      const active = await countActiveProfessionals(barbershopid);
      if (active > maxBarbers) {
        const excess = active - maxBarbers;
        throw new BillingError(409, "PLAN_TOO_SMALL", `Desative ${excess} profissional(is) ou escolha um plano maior.`);
      }
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Fluxo                                                                   */
  /* ----------------------------------------------------------------------- */

  private async run(input: CheckoutInput, { plan, cycle, withCard }: ValidInput): Promise<CheckoutResult> {
    const { barbershopid } = input;
    try {
      // Uma cobrança anterior sem resposta (timeout, análise de risco) pode ter sido aprovada: resolve antes
      // de decidir qualquer coisa, para não cancelar uma fatura que acabou de ser paga nem cobrar em dobro.
      await this.settlePendingCharges(barbershopid);

      const sub = await getOrCreateSubscription(barbershopid);
      await this.assertCanCheckout(sub, plan, barbershopid);

      let card: PaymentCard | null;
      if (withCard) {
        card = await this.cards.saveCard({
          barbershopid, userid: input.userid, cpfCnpj: input.cpfCnpj, card: input.card, holder: input.holder, remoteIp: input.remoteIp,
        });
      } else {
        card = await this.cards.getActiveCard(barbershopid);
        if (!card) throw new BillingError(409, "NO_PAYMENT_METHOD", "Cadastre os dados de pagamento para assinar.");
      }

      const paymentid = await this.prepareInvoice(sub, plan, cycle);
      const outcome = await this.engine.charge(paymentid, AttemptOrigin.CHECKOUT, { remoteIp: input.remoteIp });

      switch (outcome.result) {
        case AttemptResult.APPROVED: {
          const fresh = await getOrCreateSubscription(barbershopid);
          return {
            result: "APPROVED",
            message: MESSAGES.APPROVED,
            status: fresh.getStatus(),
            current_period_end: fresh.getCurrentPeriodEnd(),
            card: { brand: card.getBrand(), last4: card.getLast4() },
          };
        }
        case AttemptResult.REFUSED:
          throw new PaymentRefusedError(outcome.message ?? "Pagamento não autorizado.");
        case AttemptResult.PENDING_ANALYSIS:
          return { result: "PENDING_ANALYSIS", message: MESSAGES.PENDING_ANALYSIS, status: sub.getStatus() };
        case AttemptResult.TIMEOUT:
        case AttemptResult.PROCESSING:
          return { result: "PROCESSING", message: MESSAGES.PROCESSING, status: sub.getStatus() };
        default:
          // ERROR: a cobrança com certeza não passou; fatura e assinatura não mudam (decisão "j").
          throw new BillingError(502, "PAYMENT_PROVIDER_ERROR", MESSAGES.ERROR);
      }
    } finally {
      invalidateSubscriptionCache(barbershopid);
    }
  }

  /**
   * Reconcilia as remessas sem resposta definitiva das faturas em aberto da barbearia. Se alguma continuar
   * sem resposta, o checkout para aqui (409): trocar de plano agora cancelaria uma fatura que ainda pode
   * ser aprovada.
   */
  private async settlePendingCharges(barbershopid: string): Promise<void> {
    const sql = `SELECT a.attemptid FROM billing_attempt a
                   JOIN subscription_payment p ON p.paymentid = a.paymentid
                   JOIN subscription s ON s.subscriptionid = p.subscriptionid
                  WHERE s.barbershopid = ? AND p.status IN (?, ?) AND a.result IN (${UNRESOLVED.map(() => "?").join(", ")})`;
    const params = [barbershopid, InvoiceStatus.ISSUED, InvoiceStatus.FAILED, ...UNRESOLVED];

    const pending: any = await db.query(sql, params);
    if (pending.length === 0) return;
    for (const row of pending) {
      await this.engine.reconcile(row.attemptid);
    }
    if (((await db.query(sql, params)) as any[]).length > 0) {
      throw new BillingError(409, "PAYMENT_PROCESSING", MESSAGES.PENDING_INVOICE);
    }
  }

  /**
   * Fatura do 1º período, numa transação:
   * - fatura de checkout em aberto com o mesmo plano, ciclo, valor e período → reaproveita (nova remessa);
   * - qualquer outra fatura em aberto (outro plano, renovação de uma assinatura suspensa) → CANCELED
   *   (CHECKOUT_REPLACED), porque o banco só aceita uma fatura em aberto por assinatura.
   */
  private async prepareInvoice(sub: Subscription, plan: Plan, cycle: BillingCycleType): Promise<string> {
    const now = nowBillingDateTime();
    const value = cycle === "YEARLY" ? plan.getPriceYearly() : plan.getPriceMonthly();
    const start = firstPaidPeriodStart(sub.getTrialEndsAt(), sub.getStatus() === SubscriptionStatus.TRIALING, now);
    const period = computeBillingPeriod(start, cycle);

    return db.transaction(async (tx) => {
      const open = await this.openInvoice(tx, sub.getSubscriptionId());
      if (
        open &&
        open.getOrigin() === InvoiceOrigin.CHECKOUT &&
        open.getPlanId() === plan.getPlanId() &&
        open.getCycle() === cycle &&
        Number(open.getValue()) === Number(value) &&
        open.getPeriodStart() === period.periodStart
      ) {
        return open.getPaymentId();
      }

      if (open) {
        await tx.query(
          `UPDATE subscription_payment SET status = ?, cancel_reason = ?, canceled_at = ?, next_attempt_at = NULL WHERE paymentid = ?`,
          [InvoiceStatus.CANCELED, InvoiceCancelReason.CHECKOUT_REPLACED, now, open.getPaymentId()]
        );
      }

      const paymentid = randomUUID().slice(0, 30);
      await tx.query(
        `INSERT INTO subscription_payment
           (paymentid, subscriptionid, origin, planid, cycle, value, status, due_date, period_start, period_end)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          paymentid, sub.getSubscriptionId(), InvoiceOrigin.CHECKOUT, plan.getPlanId(), cycle, value,
          InvoiceStatus.ISSUED, billingDate(), period.periodStart, period.periodEnd,
        ]
      );
      return paymentid;
    });
  }

  private async openInvoice(tx: TransactionClient, subscriptionid: string): Promise<Invoice | null> {
    const rows: any = await tx.query(
      `SELECT * FROM subscription_payment WHERE subscriptionid = ? AND status IN (?, ?) FOR UPDATE`,
      [subscriptionid, InvoiceStatus.ISSUED, InvoiceStatus.FAILED]
    );
    return rows.length > 0 ? new Invoice(rows[0]) : null;
  }
}

export const checkoutService = new CheckoutService();
