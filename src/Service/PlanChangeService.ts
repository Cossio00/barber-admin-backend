import { randomUUID } from "crypto";
import db from "../dbConfig/db";
import { paymentGateway, PaymentGateway } from "../Integration/Asaas";
import { Invoice } from "../Model/Invoice";
import { Plan } from "../Model/Plan";
import { Subscription } from "../Model/Subscription";
import { addDaysToDate, billingDate, BillingCycleType, diffInDays, nowBillingDateTime } from "../Utils/BillingDates";
import { AttemptOrigin, AttemptResult, InvoiceCancelReason, InvoiceOrigin } from "../Utils/InvoiceStatus";
import { SubscriptionStatus } from "../Utils/SubscriptionStatus";
import { BillingEngine, billingEngine } from "./BillingEngine";
import { BillingError } from "./BillingError";
import { CardService } from "./CardService";
import { PaymentRefusedError } from "./CheckoutService";
import { countActiveProfessionals, getOrCreateSubscription, getPlanLimits, invalidateSubscriptionCache } from "./SubscriptionService";

/**
 * Troca de plano e de ciclo (card 13). Sem nada a atualizar no Asaas: a próxima fatura é gerada pelo agendador.
 *
 * - **Upgrade** (plano acima, mesmo ciclo): cobra na hora a diferença proporcional aos dias restantes do período,
 *   com o cartão salvo (decisão de 13/12/2026). Aprovou → plano novo na hora, preço novo congelado; recusou → nada
 *   muda. Diferença abaixo do mínimo do Asaas → upgrade sem cobrança.
 * - **Downgrade** (plano abaixo, mesmo ciclo) e **troca de ciclo**: agendados para a próxima fatura
 *   (`pending_planid`, `pending_cycle`, `pending_price`). O plano muda quando ela é paga.
 * - **Voltar ao plano e ciclo atuais** com troca agendada: desfaz a troca; o preço congelado continua.
 */

export type ChangeType = "UPGRADE" | "SCHEDULED" | "REVERTED";
export type ChangeResultType = "APPROVED" | "PENDING_ANALYSIS" | "PROCESSING";

export type ChangePlanInput = { barbershopid: string; planid: unknown; cycle: unknown; remoteIp?: string };

export type ChangePlanResult = {
  type: ChangeType;
  /** Upgrade: resultado da cobrança (APPROVED também quando não houve cobrança). */
  result: ChangeResultType | null;
  planid: string;
  cycle: string;
  price: number | null;
  pending_planid: string | null;
  pending_cycle: string | null;
  pending_price: number | null;
  /** Data em que a troca vale: hoje no upgrade, o dia seguinte ao fim do período na troca agendada. */
  effective_at: string | null;
  charged_value: number | null;
  message: string;
};

/** Prévia da troca: o que vai acontecer se o dono confirmar. `price` é o preço de lista do plano no ciclo. */
export type ChangePreview = {
  type: ChangeType;
  planid: string;
  plan_name: string;
  cycle: BillingCycleType;
  price: number;
  /** Upgrade: valor cobrado agora (0 abaixo do mínimo do Asaas). Agendada/desfazer: 0. */
  charge_value: number;
  effective_at: string | null;
  /** Upgrade com cobrança: cartão que será cobrado. */
  card: { brand: string | null; last4: string | null } | null;
  message: string;
};

type Decision =
  | { type: "REVERTED"; current: Plan }
  | { type: "UPGRADE"; targetPrice: number; diff: number }
  | { type: "SCHEDULED"; targetPrice: number; pendingPlanid: string | null; pendingCycle: BillingCycleType | null; effective: string; label: string };

const CYCLES: BillingCycleType[] = ["MONTHLY", "YEARLY"];
/** Valor mínimo de uma cobrança no Asaas (R$ 5,00). Diferença menor: upgrade sem cobrança. */
export const MIN_CHARGE_VALUE = 5;

/** "R$ 1.234,56" (sem o espaço não separável do Intl, para a mensagem ser estável). */
const brl = (v: number) => {
  const [int, dec] = v.toFixed(2).split(".");
  return `R$ ${int.replace(/\B(?=(\d{3})+(?!\d))/g, ".")},${dec}`;
};
const br = (ymd: string) => ymd.slice(0, 10).split("-").reverse().join("/");
const round2 = (v: number) => Math.round(v * 100) / 100;

export class PlanChangeService {
  private readonly cards: CardService;

  constructor(
    private readonly gateway: PaymentGateway = paymentGateway,
    private readonly engine: BillingEngine = billingEngine
  ) {
    this.cards = new CardService(gateway);
  }

  async changePlan(input: ChangePlanInput): Promise<ChangePlanResult> {
    const { plan, cycle } = await this.validate(input);
    try {
      const locked = await db.withLock(`checkout:${input.barbershopid}`, 0, () => this.run(input, plan, cycle));
      if (!locked.acquired) {
        throw new BillingError(409, "CHECKOUT_IN_PROGRESS", "Já existe uma operação de pagamento em andamento para esta barbearia. Aguarde alguns segundos.");
      }
      return locked.result;
    } finally {
      invalidateSubscriptionCache(input.barbershopid);
    }
  }

  /* ----------------------------------------------------------------------- */

  private async validate(input: ChangePlanInput): Promise<{ plan: Plan; cycle: BillingCycleType }> {
    if (typeof input.cycle !== "string" || !CYCLES.includes(input.cycle as BillingCycleType)) {
      throw new BillingError(400, "INVALID_CYCLE", "Ciclo inválido. Use MONTHLY ou YEARLY.");
    }
    if (typeof input.planid !== "string" || !input.planid) {
      throw new BillingError(400, "INVALID_PLAN", "Plano inválido.");
    }
    const rows: any = await db.query(`SELECT * FROM plan WHERE planid = ? AND active = 1`, [input.planid]);
    if (rows.length === 0) throw new BillingError(400, "INVALID_PLAN", "Plano inválido ou indisponível.");
    return { plan: new Plan(rows[0]), cycle: input.cycle as BillingCycleType };
  }

  /**
   * Prévia da troca (card 15), sem lock e sem gravar nada: mesma decisão e mesmas recusas do `changePlan`,
   * para a tela mostrar o valor do upgrade ou a data em que a troca agendada vale antes de confirmar.
   */
  async previewChange(input: Omit<ChangePlanInput, "remoteIp">): Promise<ChangePreview> {
    const { plan, cycle } = await this.validate(input);
    const sub = await getOrCreateSubscription(input.barbershopid);
    const now = nowBillingDateTime();
    await this.assertCanChange(sub, now);
    const decision = await this.decide(sub, plan, cycle, now);

    const base = { planid: plan.getPlanId(), plan_name: plan.getName(), cycle, price: priceOf(plan, cycle), card: null };
    switch (decision.type) {
      case "REVERTED":
        return { ...base, type: "REVERTED", charge_value: 0, effective_at: null, message: `A troca agendada será cancelada e você continua no plano ${decision.current.getName()}.` };
      case "SCHEDULED": {
        assertFits(plan, await countActiveProfessionals(input.barbershopid));
        return { ...base, type: "SCHEDULED", charge_value: 0, effective_at: decision.effective, message: `Plano alterado para ${decision.label} a partir de ${br(decision.effective)}.` };
      }
      case "UPGRADE": {
        assertFits(plan, await countActiveProfessionals(input.barbershopid));
        if (decision.diff < MIN_CHARGE_VALUE) {
          return { ...base, type: "UPGRADE", charge_value: 0, effective_at: billingDate(), message: `O plano muda para ${plan.getName()} na hora, sem cobrança adicional.` };
        }
        this.assertCanChargeUpgrade();
        const card = await this.cards.getActiveCard(input.barbershopid);
        if (!card) throw noCardForUpgrade();
        return {
          ...base,
          type: "UPGRADE",
          charge_value: decision.diff,
          effective_at: billingDate(),
          card: { brand: card.getBrand(), last4: card.getLast4() },
          message: `Cobraremos ${brl(decision.diff)} agora, proporcional aos dias que faltam no período. O plano muda para ${plan.getName()} assim que o pagamento for aprovado.`,
        };
      }
    }
  }

  private async run(input: ChangePlanInput, target: Plan, cycle: BillingCycleType): Promise<ChangePlanResult> {
    const sub = await getOrCreateSubscription(input.barbershopid);
    const now = nowBillingDateTime();
    await this.assertCanChange(sub, now);
    const decision = await this.decide(sub, target, cycle, now);

    switch (decision.type) {
      case "REVERTED":
        await this.writePending(sub, null, null, null);
        return this.result(input.barbershopid, "REVERTED", null, null, `Troca cancelada. Você continua no plano ${decision.current.getName()}.`);
      case "UPGRADE":
        return this.upgrade(input, sub, target, decision.targetPrice, decision.diff);
      case "SCHEDULED":
        // Agendada: downgrade e/ou troca de ciclo. O limite vale já (decisão de 13/12/2026), então checa agora.
        await this.writePending(sub, decision.pendingPlanid, decision.pendingCycle, decision.targetPrice, target);
        return this.result(input.barbershopid, "SCHEDULED", null, null, `Plano alterado para ${decision.label} a partir de ${br(decision.effective)}.`);
    }
  }

  /** Que tipo de troca é: desfazer a agendada, upgrade (com a diferença proporcional) ou agendada. Não grava nada. */
  private async decide(sub: Subscription, target: Plan, cycle: BillingCycleType, now: string): Promise<Decision> {
    const current = await this.loadPlan(sub.getPlanId());
    if (target.getPlanId() === sub.getPlanId() && cycle === sub.getCycle()) {
      if (!sub.hasPendingChange()) throw new BillingError(409, "SAME_PLAN", "Este já é o seu plano atual.");
      return { type: "REVERTED", current };
    }

    const targetPrice = priceOf(target, cycle);
    if (cycle === sub.getCycle() && Number(target.getSortOrder()) > Number(current.getSortOrder())) {
      return { type: "UPGRADE", targetPrice, diff: await this.proratedDifference(sub, targetPrice, now) };
    }

    const cycleChanged = cycle !== sub.getCycle();
    return {
      type: "SCHEDULED",
      targetPrice,
      pendingPlanid: target.getPlanId() !== sub.getPlanId() ? target.getPlanId() : null,
      pendingCycle: cycleChanged ? cycle : null,
      effective: addDaysToDate(sub.getCurrentPeriodEnd()!.slice(0, 10), 1),
      label: cycleChanged ? `${target.getName()} ${cycle === "YEARLY" ? "anual" : "mensal"}` : target.getName(),
    };
  }

  private async assertCanChange(sub: Subscription, now: string): Promise<void> {
    const status = sub.getStatus();
    if (status === SubscriptionStatus.COMPED) {
      throw new BillingError(409, "COMPED_ACCOUNT", "Conta cortesia não tem troca de plano.");
    }
    if (status === SubscriptionStatus.PAST_DUE || status === SubscriptionStatus.SUSPENDED) {
      throw new BillingError(409, "PAYMENT_OVERDUE", "Regularize o pagamento antes de trocar de plano.");
    }
    if (status !== SubscriptionStatus.ACTIVE) {
      throw new BillingError(409, "USE_CHECKOUT", "Você ainda não tem uma assinatura ativa. Escolha o plano ao assinar.");
    }
    if (Number(sub.getCancelAtPeriodEnd()) === 1) {
      throw new BillingError(409, "CANCEL_SCHEDULED", "Reative a assinatura antes de trocar de plano.");
    }
    const open: any = await db.query(
      `SELECT 1 FROM subscription_payment WHERE subscriptionid = ? AND status IN ('ISSUED', 'FAILED') LIMIT 1`,
      [sub.getSubscriptionId()]
    );
    // Período acabou e a renovação ainda não saiu (o job roda uma vez por dia): mesma situação de fatura em cobrança.
    if (open.length > 0 || !sub.getCurrentPeriodEnd() || sub.getCurrentPeriodEnd()! < now) {
      throw new BillingError(409, "CHARGE_IN_PROGRESS", "Aguarde a cobrança em andamento antes de trocar de plano.");
    }
  }

  /**
   * Grava a troca agendada (ou a desfaz, com tudo null) numa transação que trava a assinatura: o cadastro de
   * barbeiros concorrente fica em fila, e o limite é conferido com a contagem de dentro da transação.
   */
  private async writePending(sub: Subscription, planid: string | null, cycle: BillingCycleType | null, price: number | null, target?: Plan): Promise<void> {
    await db.transaction(async (tx) => {
      const { active } = await getPlanLimits(tx, sub.getBarbershopId());
      if (target) assertFits(target, active);
      await tx.query(
        `UPDATE subscription SET pending_planid = ?, pending_cycle = ?, pending_price = ? WHERE subscriptionid = ?`,
        [planid, cycle, planid || cycle ? price : null, sub.getSubscriptionId()]
      );
    });
  }

  /* ------------------------------- Upgrade -------------------------------- */

  private async upgrade(input: ChangePlanInput, sub: Subscription, target: Plan, targetPrice: number, diff: number): Promise<ChangePlanResult> {
    assertFits(target, (await getPlanLimits(db, sub.getBarbershopId())).active);
    const today = billingDate();

    if (diff < MIN_CHARGE_VALUE) {
      // Sem cobrança: aplica como um upgrade pago, pela mesma transição.
      await db.transaction(async (tx) => {
        await getPlanLimits(tx, sub.getBarbershopId()); // trava a assinatura
        await tx.query(
          `UPDATE subscription SET planid = ?, price = ?, pending_planid = NULL, pending_cycle = NULL, pending_price = NULL
            WHERE subscriptionid = ? AND status = 'active'`,
          [target.getPlanId(), targetPrice, sub.getSubscriptionId()]
        );
      });
      return this.result(input.barbershopid, "UPGRADE", "APPROVED", 0, `Plano alterado para ${target.getName()}.`);
    }

    this.assertCanChargeUpgrade();
    if (!(await this.cards.getActiveCard(input.barbershopid))) throw noCardForUpgrade();

    const paymentid = randomUUID().slice(0, 30);
    await db.query(
      `INSERT INTO subscription_payment (paymentid, subscriptionid, origin, planid, cycle, value, status, due_date, period_start, period_end)
       VALUES (?, ?, ?, ?, ?, ?, 'ISSUED', ?, ?, ?)`,
      [paymentid, sub.getSubscriptionId(), InvoiceOrigin.UPGRADE, target.getPlanId(), sub.getCycle(), diff, today, `${today} 00:00:00`, sub.getCurrentPeriodEnd()]
    );

    let outcome;
    try {
      outcome = await this.engine.charge(paymentid, AttemptOrigin.UPGRADE, { remoteIp: input.remoteIp });
    } catch (err) {
      await this.cancelUpgradeInvoice(paymentid);
      throw err;
    }

    const charged = `Cobramos ${brl(diff)}, proporcional aos dias que faltam no período.`;
    switch (outcome.result) {
      case AttemptResult.APPROVED:
        return this.result(input.barbershopid, "UPGRADE", "APPROVED", diff, `Plano alterado para ${target.getName()}. ${charged}`);
      case AttemptResult.REFUSED:
        // O motor já cancelou a fatura (upgrade recusado não fica em aberto).
        throw new PaymentRefusedError(outcome.message ?? "Pagamento recusado. O plano não foi alterado.");
      case AttemptResult.PENDING_ANALYSIS:
        return this.result(input.barbershopid, "UPGRADE", "PENDING_ANALYSIS", diff, "Pagamento em análise. O plano muda assim que for confirmado.");
      case AttemptResult.TIMEOUT:
      case AttemptResult.PROCESSING:
        return this.result(input.barbershopid, "UPGRADE", "PROCESSING", diff, "Estamos confirmando seu pagamento. O plano muda assim que for confirmado.");
      default:
        // ERROR: a cobrança com certeza não passou. A fatura não fica aberta bloqueando a renovação.
        await this.cancelUpgradeInvoice(paymentid);
        throw new BillingError(502, "PAYMENT_PROVIDER_ERROR", "Não foi possível processar o pagamento agora. Tente novamente em instantes.");
    }
  }

  /**
   * (preço novo − preço congelado) × dias restantes / dias do período, contando hoje. Os dias do período vêm da
   * fatura paga que cobre o período vigente.
   */
  private async proratedDifference(sub: Subscription, targetPrice: number, now: string): Promise<number> {
    const end = sub.getCurrentPeriodEnd()!.slice(0, 10);
    const rows: any = await db.query(
      `SELECT * FROM subscription_payment
        WHERE subscriptionid = ? AND status = 'PAID' AND origin <> 'UPGRADE' AND period_end = ?
        ORDER BY paid_at DESC LIMIT 1`,
      [sub.getSubscriptionId(), sub.getCurrentPeriodEnd()]
    );
    const start = rows.length > 0 ? new Invoice(rows[0]).getPeriodStart().slice(0, 10) : null;
    const total = start ? diffInDays(start, end) + 1 : sub.getCycle() === "YEARLY" ? 365 : 30;
    const remaining = Math.min(total, Math.max(0, diffInDays(now.slice(0, 10), end) + 1));
    const delta = targetPrice - Number(sub.getPrice() ?? 0);
    return delta <= 0 ? 0 : round2((delta * remaining) / total);
  }

  private assertCanChargeUpgrade(): void {
    if (!this.gateway.isConfigured()) {
      throw new BillingError(503, "PAYMENT_NOT_CONFIGURED", "Integração de pagamento não configurada.");
    }
  }

  private async cancelUpgradeInvoice(paymentid: string): Promise<void> {
    await db.query(
      `UPDATE subscription_payment p
          SET p.status = 'CANCELED', p.cancel_reason = ?, p.canceled_at = ?, p.next_attempt_at = NULL
        WHERE p.paymentid = ? AND p.status IN ('ISSUED', 'FAILED')
          AND NOT EXISTS (SELECT 1 FROM billing_attempt a WHERE a.paymentid = p.paymentid AND a.result IN ('PROCESSING', 'PENDING_ANALYSIS', 'TIMEOUT'))`,
      [InvoiceCancelReason.UPGRADE_FAILED, nowBillingDateTime(), paymentid]
    );
  }

  /* ------------------------------- Leituras -------------------------------- */

  private async loadPlan(planid: string): Promise<Plan> {
    const rows: any = await db.query(`SELECT * FROM plan WHERE planid = ?`, [planid]);
    return new Plan(rows[0]);
  }

  private async result(
    barbershopid: string, type: ChangeType, result: ChangeResultType | null, charged: number | null, message: string
  ): Promise<ChangePlanResult> {
    invalidateSubscriptionCache(barbershopid);
    const sub = await getOrCreateSubscription(barbershopid);
    const pending = sub.hasPendingChange();
    return {
      type,
      result,
      planid: sub.getPlanId(),
      cycle: sub.getCycle(),
      price: sub.getPrice(),
      pending_planid: sub.getPendingPlanId(),
      pending_cycle: sub.getPendingCycle(),
      pending_price: sub.getPendingPrice(),
      effective_at:
        type === "UPGRADE" ? billingDate()
        : pending && sub.getCurrentPeriodEnd() ? addDaysToDate(sub.getCurrentPeriodEnd()!.slice(0, 10), 1)
        : null,
      charged_value: charged,
      message,
    };
  }
}

function priceOf(plan: Plan, cycle: BillingCycleType): number {
  return Number(cycle === "YEARLY" ? plan.getPriceYearly() : plan.getPriceMonthly());
}

function noCardForUpgrade(): BillingError {
  return new BillingError(409, "NO_PAYMENT_METHOD", "Cadastre os dados de pagamento para fazer o upgrade.");
}

function assertFits(plan: Plan, active: number): void {
  const max = plan.getMaxBarbers();
  if (max !== null && max !== undefined && active > Number(max)) {
    const excess = active - Number(max);
    throw new BillingError(409, "PLAN_TOO_SMALL", `Desative ${excess} profissional(is) antes de mudar para este plano.`);
  }
}

export const planChangeService = new PlanChangeService();
