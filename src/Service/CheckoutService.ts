import { randomUUID } from "crypto";
import db from "../dbConfig/db";
import { AsaasError, AsaasPayment, paymentGateway, PaymentGateway } from "../Integration/Asaas";
import { Plan } from "../Model/Plan";
import { Subscription } from "../Model/Subscription";
import { billingDate, computeBillingPeriod, firstPaidPeriodStart, nowBillingDateTime } from "../Utils/BillingDates";
import { InvoiceCancelReason, InvoiceOrigin, InvoiceStatus, mapAsaasPaymentStatus } from "../Utils/InvoiceStatus";
import { SubscriptionStatus } from "../Utils/SubscriptionStatus";
import { isValidCpfCnpj, onlyDigits } from "../Utils/Validators";
import { countActiveProfessionals, getOrCreateSubscription, invalidateSubscriptionCache } from "./SubscriptionService";

/**
 * Checkout da assinatura (card 05): transforma o trial (ou uma assinatura encerrada) em assinatura paga
 * no Asaas e devolve o link da 1ª fatura. Os dados do cartão nunca passam pelo servidor.
 *
 * O status local NÃO muda aqui: só o webhook de pagamento confirmado (card 06) ativa a assinatura.
 */

export type BillingCycle = "MONTHLY" | "YEARLY";

export type CheckoutInput = {
  barbershopid: string;
  userid: string;
  planid: unknown;
  cycle: unknown;
  cpfCnpj: unknown;
};

export type CheckoutResult = { invoiceUrl: string; status: string };

/** Erro de regra de negócio do checkout, já com o status HTTP adequado. */
export class CheckoutError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "CheckoutError";
  }
}

const CYCLES: BillingCycle[] = ["MONTHLY", "YEARLY"];
const PAID_STATUSES = new Set(["CONFIRMED", "RECEIVED", "RECEIVED_IN_CASH"]);
/** Status que ainda têm uma assinatura vigente: o caminho é a troca de plano (card 11). */
const ALREADY_SUBSCRIBED = new Set<string>([SubscriptionStatus.ACTIVE, SubscriptionStatus.PAST_DUE]);
const FIRST_PAYMENT_ATTEMPTS = 4;
const FIRST_PAYMENT_RETRY_MS = 750;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class CheckoutService {
  constructor(private readonly gateway: PaymentGateway = paymentGateway) {}

  async checkout(input: CheckoutInput): Promise<CheckoutResult> {
    const { cycle, cpfCnpj, plan } = await this.validate(input);

    // Uma barbearia, um checkout por vez: impede duas assinaturas no Asaas por clique duplo.
    const locked = await db.withLock(`checkout:${input.barbershopid}`, 0, () =>
      this.run(input.barbershopid, input.userid, plan, cycle, cpfCnpj)
    );
    if (!locked.acquired) {
      throw new CheckoutError(409, "CHECKOUT_IN_PROGRESS", "Já existe um checkout em andamento para esta barbearia. Aguarde alguns segundos.");
    }
    return locked.result;
  }

  /* ----------------------------------------------------------------------- */
  /* Validações (antes de qualquer chamada ao Asaas)                         */
  /* ----------------------------------------------------------------------- */

  private async validate(input: CheckoutInput): Promise<{ cycle: BillingCycle; cpfCnpj: string; plan: Plan }> {
    if (typeof input.cycle !== "string" || !CYCLES.includes(input.cycle as BillingCycle)) {
      throw new CheckoutError(400, "INVALID_CYCLE", "Ciclo inválido. Use MONTHLY ou YEARLY.");
    }
    if (!isValidCpfCnpj(input.cpfCnpj)) {
      throw new CheckoutError(400, "INVALID_CPF_CNPJ", "CPF ou CNPJ inválido.");
    }
    if (typeof input.planid !== "string" || !input.planid) {
      throw new CheckoutError(400, "INVALID_PLAN", "Plano inválido.");
    }

    const rows: any = await db.query(`SELECT * FROM plan WHERE planid = ? AND active = 1`, [input.planid]);
    if (rows.length === 0) {
      throw new CheckoutError(400, "INVALID_PLAN", "Plano inválido ou indisponível.");
    }

    return { cycle: input.cycle as BillingCycle, cpfCnpj: onlyDigits(input.cpfCnpj), plan: new Plan(rows[0]) };
  }

  private async assertCanCheckout(sub: Subscription, plan: Plan, barbershopid: string): Promise<void> {
    if (sub.getStatus() === SubscriptionStatus.COMPED) {
      throw new CheckoutError(409, "COMPED_ACCOUNT", "Conta cortesia não precisa de assinatura.");
    }
    if (ALREADY_SUBSCRIBED.has(sub.getStatus())) {
      throw new CheckoutError(409, "ALREADY_SUBSCRIBED", "Barbearia já possui assinatura ativa. Use troca de plano.");
    }

    const maxBarbers = plan.getMaxBarbers();
    if (maxBarbers !== null) {
      const active = await countActiveProfessionals(barbershopid);
      if (active > maxBarbers) {
        const excess = active - maxBarbers;
        throw new CheckoutError(409, "PLAN_TOO_SMALL", `Desative ${excess} profissional(is) ou escolha um plano maior.`);
      }
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Fluxo                                                                   */
  /* ----------------------------------------------------------------------- */

  private async run(barbershopid: string, userid: string, plan: Plan, cycle: BillingCycle, cpfCnpj: string): Promise<CheckoutResult> {
    const sub = await getOrCreateSubscription(barbershopid);
    await this.assertCanCheckout(sub, plan, barbershopid);

    try {
      const customerId = await this.ensureCustomer(sub, barbershopid, userid, cpfCnpj);
      await this.removePreviousAttempt(sub);

      const value = cycle === "YEARLY" ? plan.getPriceYearly() : plan.getPriceMonthly();
      const asaasSubscriptionId = await this.createAsaasSubscription(sub, customerId, plan, cycle, value);

      // Grava os ids antes de buscar a fatura: se algo falhar daqui em diante, o próximo checkout
      // sabe qual assinatura do Asaas remover (sem recorrência duplicada).
      try {
        await db.query(
          `UPDATE subscription
              SET asaas_subscription_id = ?, planid = ?, cycle = ?, price = ?, pending_planid = NULL, pending_cycle = NULL
            WHERE subscriptionid = ?`,
          [asaasSubscriptionId, plan.getPlanId(), cycle, value, sub.getSubscriptionId()]
        );
      } catch (err) {
        await this.gateway.deleteSubscription(asaasSubscriptionId).catch(() => undefined);
        throw err;
      }

      const payment = await this.fetchFirstPayment(asaasSubscriptionId);
      await this.upsertPayment(sub, plan, cycle, payment);

      return { invoiceUrl: payment.invoiceUrl, status: sub.getStatus() };
    } catch (err) {
      throw toCheckoutError(err);
    } finally {
      invalidateSubscriptionCache(barbershopid);
    }
  }

  /** Cria o customer no Asaas (ou reaproveita o existente) e grava o CPF/CNPJ na barbearia. */
  private async ensureCustomer(sub: Subscription, barbershopid: string, userid: string, cpfCnpj: string): Promise<string> {
    const rows: any = await db.query(
      `SELECT b.barbershopname, b.cpf_cnpj, u.email, u.phone
         FROM barbershop b JOIN users u ON u.barbershopid = b.barbershopid
        WHERE b.barbershopid = ? AND u.userid = ?`,
      [barbershopid, userid]
    );
    const shop = rows[0];
    const phone = onlyDigits(shop.phone);
    const contact = {
      email: shop.email,
      ...(phone.length === 11 ? { mobilePhone: phone } : phone.length === 10 ? { phone } : {}),
    };

    let customerId = sub.getAsaasCustomerId();
    let knownCpfCnpj: string | null = shop.cpf_cnpj;

    if (!customerId) {
      // O Asaas aceita customers duplicados: reaproveita o de uma tentativa anterior (ex.: POST que deu timeout).
      const existing = await this.gateway.findCustomerByExternalReference(barbershopid);
      if (existing) {
        customerId = existing.id;
        knownCpfCnpj = existing.cpfCnpj;
      } else {
        const created = await this.gateway.createCustomer({ name: shop.barbershopname, cpfCnpj, externalReference: barbershopid, ...contact });
        customerId = created.id;
        knownCpfCnpj = cpfCnpj;
        await this.gateway.keepOnlyEmailNotifications(customerId);
      }
    }

    if (onlyDigits(knownCpfCnpj) !== cpfCnpj) {
      await this.gateway.updateCustomer(customerId, { cpfCnpj });
    }

    await db.transaction(async (tx) => {
      await tx.query(`UPDATE barbershop SET cpf_cnpj = ? WHERE barbershopid = ?`, [cpfCnpj, barbershopid]);
      await tx.query(`UPDATE subscription SET asaas_customer_id = ? WHERE subscriptionid = ?`, [customerId, sub.getSubscriptionId()]);
    });

    return customerId;
  }

  /**
   * Remove a assinatura do Asaas de uma tentativa anterior (ou de uma assinatura encerrada/suspensa),
   * para não existirem duas recorrências. Se ela tiver um pagamento confirmado que o sistema ainda não
   * registrou (webhook a caminho), não remove: o pagamento está sendo processado.
   */
  private async removePreviousAttempt(sub: Subscription): Promise<void> {
    const previousId = sub.getAsaasSubscriptionId();
    if (!previousId) return;

    let payments: AsaasPayment[];
    try {
      payments = await this.gateway.listSubscriptionPayments(previousId);
    } catch (err) {
      if (err instanceof AsaasError && err.status === 404) return; // já não existe no Asaas
      throw err;
    }

    const paidIds = payments.filter((p) => PAID_STATUSES.has(String(p.status))).map((p) => p.id);
    if (paidIds.length > 0) {
      // db.query usa prepared statements, que não expandem arrays: um "?" por id.
      const recorded: any = await db.query(
        `SELECT asaas_payment_id FROM subscription_payment WHERE paid_at IS NOT NULL AND asaas_payment_id IN (${paidIds.map(() => "?").join(", ")})`,
        paidIds
      );
      const recordedIds = new Set(recorded.map((r: any) => r.asaas_payment_id));
      if (paidIds.some((id) => !recordedIds.has(id))) {
        throw new CheckoutError(409, "PAYMENT_PROCESSING", "Já existe um pagamento confirmado sendo processado. Aguarde alguns minutos e atualize a página.");
      }
    }

    await this.gateway.deleteSubscription(previousId).catch((err) => {
      if (err instanceof AsaasError && err.status === 404) return;
      throw err;
    });
  }

  /** Cria a assinatura no Asaas. Num timeout/erro de rede, procura e remove a que possa ter sido criada. */
  private async createAsaasSubscription(sub: Subscription, customer: string, plan: Plan, cycle: BillingCycle, value: number): Promise<string> {
    const externalReference = sub.getSubscriptionId();
    try {
      const created = await this.gateway.createSubscription({
        customer,
        value,
        cycle,
        nextDueDate: billingDate(), // 1ª cobrança hoje: o cartão é capturado na fatura hospedada
        description: `Barber Admin - Plano ${plan.getName()} (${cycle === "YEARLY" ? "anual" : "mensal"})`,
        externalReference,
      });
      return created.id;
    } catch (err) {
      if (err instanceof AsaasError && (err.kind === "TIMEOUT" || err.kind === "NETWORK")) {
        const orphans = await this.gateway.findSubscriptionsByExternalReference(externalReference).catch(() => []);
        for (const orphan of orphans) {
          await this.gateway.deleteSubscription(orphan.id).catch(() => undefined);
        }
      }
      throw err;
    }
  }

  /** A 1ª cobrança costuma existir logo após criar a assinatura; repete a consulta algumas vezes por segurança. */
  private async fetchFirstPayment(asaasSubscriptionId: string): Promise<AsaasPayment> {
    for (let attempt = 1; attempt <= FIRST_PAYMENT_ATTEMPTS; attempt++) {
      const payments = await this.gateway.listSubscriptionPayments(asaasSubscriptionId);
      const first = [...payments].sort((a, b) => a.dueDate.localeCompare(b.dueDate))[0];
      if (first?.invoiceUrl) return first;
      if (attempt < FIRST_PAYMENT_ATTEMPTS) await sleep(FIRST_PAYMENT_RETRY_MS);
    }
    throw new CheckoutError(502, "INVOICE_NOT_READY", "A fatura ainda está sendo gerada. Tente novamente em instantes.");
  }

  /**
   * Grava a fatura do 1º período (formato do card 06). Transitório até o card 08, que troca a assinatura do
   * Asaas pela cobrança própria. Numa transação: a fatura de checkout de uma tentativa anterior vira
   * CANCELED (CHECKOUT_REPLACED), porque o banco só aceita uma fatura em aberto por assinatura.
   */
  private async upsertPayment(sub: Subscription, plan: Plan, cycle: BillingCycle, payment: AsaasPayment): Promise<void> {
    const now = nowBillingDateTime();
    const start = firstPaidPeriodStart(sub.getTrialEndsAt(), sub.getStatus() === SubscriptionStatus.TRIALING, now);
    const period = computeBillingPeriod(start, cycle);
    const status = mapAsaasPaymentStatus(payment.status) ?? InvoiceStatus.ISSUED;

    await db.transaction(async (tx) => {
      await tx.query(
        `UPDATE subscription_payment
            SET status = ?, cancel_reason = ?, canceled_at = ?
          WHERE subscriptionid = ? AND status IN (?, ?) AND (asaas_payment_id IS NULL OR asaas_payment_id <> ?)`,
        [InvoiceStatus.CANCELED, InvoiceCancelReason.CHECKOUT_REPLACED, now, sub.getSubscriptionId(), InvoiceStatus.ISSUED, InvoiceStatus.FAILED, payment.id]
      );
      await tx.query(
        `INSERT INTO subscription_payment
           (paymentid, subscriptionid, origin, planid, cycle, asaas_payment_id, value, status, asaas_status, due_date, period_start, period_end)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE value = VALUES(value), asaas_status = VALUES(asaas_status), due_date = VALUES(due_date)`,
        [
          randomUUID().slice(0, 30), sub.getSubscriptionId(), InvoiceOrigin.CHECKOUT, plan.getPlanId(), cycle, payment.id,
          payment.value, status, payment.status, payment.dueDate, period.periodStart, period.periodEnd,
        ]
      );
    });
  }
}

/** Erros do Asaas viram 502/503 com mensagem amigável; erros de negócio passam como estão. */
function toCheckoutError(err: unknown): unknown {
  if (err instanceof CheckoutError) return err;
  if (err instanceof AsaasError) {
    if (err.kind === "NOT_CONFIGURED") {
      return new CheckoutError(503, "PAYMENT_NOT_CONFIGURED", err.message);
    }
    // O Asaas recusou algum dado (ex.: e-mail ou telefone do dono): a descrição dele é legível para o usuário.
    if (err.kind === "HTTP" && err.status === 400 && err.errors[0]?.description) {
      return new CheckoutError(400, "PAYMENT_DATA_REJECTED", err.errors[0].description);
    }
    return new CheckoutError(502, "PAYMENT_PROVIDER_ERROR", "Não foi possível gerar o pagamento agora. Tente novamente em instantes.");
  }
  return err;
}

export const checkoutService = new CheckoutService();
