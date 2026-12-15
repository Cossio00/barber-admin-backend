import { randomUUID } from "crypto";
import db from "../dbConfig/db";
import { AsaasError, paymentGateway, PaymentGateway } from "../Integration/Asaas";
import { PaymentCard } from "../Model/PaymentCard";
import { billingDate, nowBillingDateTime } from "../Utils/BillingDates";
import { SubscriptionStatus } from "../Utils/SubscriptionStatus";
import {
  isBlank, isValidCardExpiry, isValidCardNumber, isValidCcv, isValidCpfCnpj, isValidEmail,
  isValidPhone, isValidPostalCode, normalizeEmail, onlyDigits,
} from "../Utils/Validators";
import { AsaasCustomerService } from "./AsaasCustomerService";
import { BillingError } from "./BillingError";
import { getOrCreateSubscription } from "./SubscriptionService";

/**
 * Dados de pagamento da barbearia: embarque do cartão (tokenização) e o titular.
 *
 * Número, validade e CVV existem só na memória durante a tokenização: não vão para o banco,
 * para o log nem para mensagens de erro. Ficam guardados o token, a bandeira, os 4 últimos
 * dígitos, o nome impresso e o titular.
 */

export type CardInput = {
  holderName: unknown;
  number: unknown;
  expiryMonth: unknown;
  expiryYear: unknown;
  ccv: unknown;
};

export type HolderInput = {
  name: unknown;
  email: unknown;
  cpfCnpj: unknown;
  postalCode: unknown;
  addressNumber: unknown;
  phone: unknown;
};

export type SaveCardInput = {
  barbershopid: string;
  userid: string;
  /** CPF/CNPJ da barbearia (o pagador no Asaas). */
  cpfCnpj: unknown;
  card: CardInput | undefined;
  holder: HolderInput | undefined;
  remoteIp: string;
};

const DEFAULT_MAX_SUBMISSIONS_PER_DAY = 2;
const DEFAULT_MIN_INTERVAL_MINUTES = 60;
const NAME_MAX = 100;

/** Máximo de cartões enviados por barbearia em 24 h (BILLING_MAX_CARD_SUBMISSIONS_PER_DAY; padrão 2, decisão D27-c). */
export function maxCardSubmissionsPerDay(): number {
  const value = Number(process.env.BILLING_MAX_CARD_SUBMISSIONS_PER_DAY);
  return Number.isInteger(value) && value >= 1 ? value : DEFAULT_MAX_SUBMISSIONS_PER_DAY;
}

/** Intervalo mínimo entre dois envios (BILLING_CARD_MIN_INTERVAL_MINUTES; padrão 60; 0 desliga). */
export function cardMinIntervalMinutes(): number {
  const raw = process.env.BILLING_CARD_MIN_INTERVAL_MINUTES?.trim();
  const value = Number(raw);
  return raw && Number.isInteger(value) && value >= 0 ? value : DEFAULT_MIN_INTERVAL_MINUTES;
}

/** "45 min", "1 h", "23 h": espera arredondada para cima. */
function waitText(seconds: number): string {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  return minutes < 60 ? `${minutes} min` : `${Math.ceil(minutes / 60)} h`;
}

type ValidCard = {
  cpfCnpj: string;
  card: { holderName: string; number: string; expiryMonth: string; expiryYear: string; ccv: string };
  holder: { name: string; email: string; cpfCnpj: string; postalCode: string; addressNumber: string; phone: string };
};

const invalid = (message: string) => new BillingError(400, "INVALID_PAYMENT_DATA", message);

/** Validação local completa, antes de qualquer chamada ao Asaas. */
export function validateCardInput(input: Pick<SaveCardInput, "cpfCnpj" | "card" | "holder">, today = billingDate()): ValidCard {
  const { card, holder } = input;
  if (!isValidCpfCnpj(input.cpfCnpj)) throw invalid("CPF ou CNPJ da barbearia inválido.");
  if (!card || typeof card !== "object") throw invalid("Informe os dados do cartão.");
  if (!holder || typeof holder !== "object") throw invalid("Informe os dados do titular do cartão.");

  if (isBlank(card.holderName) || String(card.holderName).trim().length > NAME_MAX) throw invalid("Nome impresso no cartão inválido.");
  if (!isValidCardNumber(card.number)) throw invalid("Número do cartão inválido.");
  const month = String(card.expiryMonth ?? "").padStart(2, "0");
  const year = String(card.expiryYear ?? "");
  if (!isValidCardExpiry(month, year, today)) throw invalid("Validade do cartão inválida ou vencida.");
  if (!isValidCcv(card.ccv)) throw invalid("Código de segurança inválido.");

  if (isBlank(holder.name) || String(holder.name).trim().length > NAME_MAX) throw invalid("Nome do titular inválido.");
  if (!isValidEmail(holder.email)) throw invalid("E-mail do titular inválido.");
  if (!isValidCpfCnpj(holder.cpfCnpj)) throw invalid("CPF ou CNPJ do titular inválido.");
  if (!isValidPostalCode(holder.postalCode)) throw invalid("CEP do titular inválido.");
  if (isBlank(holder.addressNumber) || String(holder.addressNumber).trim().length > 20) throw invalid("Número do endereço do titular inválido.");
  if (!isValidPhone(holder.phone)) throw invalid("Telefone do titular inválido.");

  return {
    cpfCnpj: onlyDigits(input.cpfCnpj),
    card: {
      holderName: String(card.holderName).trim(),
      number: onlyDigits(card.number),
      expiryMonth: month,
      expiryYear: year,
      ccv: String(card.ccv),
    },
    holder: {
      name: String(holder.name).trim(),
      email: normalizeEmail(holder.email),
      cpfCnpj: onlyDigits(holder.cpfCnpj),
      postalCode: onlyDigits(holder.postalCode),
      addressNumber: String(holder.addressNumber).trim(),
      phone: onlyDigits(holder.phone),
    },
  };
}

/** Mensagem do Asaas, sem nada que pareça número de cartão ou documento. */
function safeMessage(err: AsaasError): string {
  const description = err.errors[0]?.description || "Cartão não autorizado. Verifique os dados ou use outro cartão.";
  return description.replace(/\d[\d .\-/]{9,}\d/g, "***").slice(0, 255);
}

export class CardService {
  private readonly customers: AsaasCustomerService;

  constructor(private readonly gateway: PaymentGateway = paymentGateway) {
    this.customers = new AsaasCustomerService(gateway);
  }

  /** Cartão ativo (dados de pagamento) da barbearia, ou null. */
  async getActiveCard(barbershopid: string): Promise<PaymentCard | null> {
    const rows: any = await db.query(`SELECT * FROM payment_card WHERE barbershopid = ? AND status = 'ACTIVE'`, [barbershopid]);
    return rows.length > 0 ? new PaymentCard(rows[0]) : null;
  }

  /**
   * Embarque do cartão: valida, garante o customer, tokeniza e troca o cartão ativo numa transação.
   * Cartão recusado na tokenização fica registrado como REJECTED (conta no limite diário) e lança 402.
   */
  async saveCard(input: SaveCardInput): Promise<PaymentCard> {
    const data = validateCardInput(input);
    if (!this.gateway.isConfigured()) {
      throw new BillingError(503, "PAYMENT_NOT_CONFIGURED", "Integração de pagamento não configurada.");
    }

    const locked = await db.withLock(`card:${input.barbershopid}`, 0, () => this.saveLocked(input, data));
    if (!locked.acquired) {
      throw new BillingError(409, "CARD_IN_PROGRESS", "Já existe um cadastro de cartão em andamento. Aguarde alguns segundos.");
    }
    return locked.result;
  }

  /** Proteção contra teste de cartão roubado: poucos envios em 24 h, e espaçados. Recusados também contam. */
  private async assertSubmissionAllowed(barbershopid: string): Promise<void> {
    // Idades medidas pelo relógio do MySQL, o mesmo que grava created_at. Do envio mais recente para o mais antigo.
    const recent: any = await db.query(
      `SELECT TIMESTAMPDIFF(SECOND, created_at, NOW()) AS age FROM payment_card
        WHERE barbershopid = ? AND created_at > NOW() - INTERVAL 1 DAY ORDER BY created_at DESC`,
      [barbershopid]
    );
    const max = maxCardSubmissionsPerDay();
    if (recent.length >= max) {
      // Libera quando o envio que ocupa a última vaga completar 24 h.
      const wait = 24 * 3600 - Number(recent[max - 1].age);
      throw new BillingError(429, "TOO_MANY_CARD_ATTEMPTS", `Limite de envios de cartão em 24 horas atingido. Tente novamente em ${waitText(wait)}.`);
    }
    if (recent.length > 0) {
      const wait = cardMinIntervalMinutes() * 60 - Number(recent[0].age);
      if (wait > 0) {
        throw new BillingError(429, "TOO_MANY_CARD_ATTEMPTS", `Aguarde ${waitText(wait)} para enviar um cartão novamente.`);
      }
    }
  }

  private async saveLocked(input: SaveCardInput, data: ValidCard): Promise<PaymentCard> {
    const sub = await getOrCreateSubscription(input.barbershopid);
    if (sub.getStatus() === SubscriptionStatus.COMPED) {
      throw new BillingError(409, "COMPED_ACCOUNT", "Conta cortesia não precisa de dados de pagamento.");
    }

    await this.assertSubmissionAllowed(input.barbershopid);

    let customerId: string;
    try {
      customerId = await this.customers.ensureCustomer(sub, input.barbershopid, input.userid, data.cpfCnpj);
    } catch (err) {
      throw toBillingError(err);
    }

    const last4 = data.card.number.slice(-4);
    const base = {
      barbershopid: input.barbershopid,
      holder_name: data.card.holderName,
      holder_full_name: data.holder.name,
      holder_cpf_cnpj: data.holder.cpfCnpj,
      holder_email: data.holder.email,
      holder_phone: data.holder.phone,
      holder_postal_code: data.holder.postalCode,
      holder_address_number: data.holder.addressNumber,
      remote_ip: input.remoteIp,
      created_by: input.userid,
    };

    let token;
    try {
      token = await this.gateway.tokenizeCreditCard({
        customer: customerId,
        creditCard: data.card,
        creditCardHolderInfo: data.holder,
        remoteIp: input.remoteIp,
      });
    } catch (err) {
      if (err instanceof AsaasError && err.kind !== "NOT_CONFIGURED") {
        const refused = err.kind === "HTTP" && err.status === 400;
        await insertCard({
          ...base, status: "REJECTED", asaas_card_token: null, brand: null, last4,
          error_code: refused ? err.code ?? "refused" : err.kind,
          error_message: refused ? safeMessage(err) : "Falha de comunicação com o meio de pagamento.",
        });
        if (refused) throw new BillingError(402, "CARD_REJECTED", safeMessage(err));
      }
      throw toBillingError(err);
    }

    const cardid = randomUUID().slice(0, 30);
    await db.transaction(async (tx) => {
      await tx.query(
        `UPDATE payment_card SET status = 'REPLACED', replaced_at = ? WHERE barbershopid = ? AND status = 'ACTIVE'`,
        [nowBillingDateTime(), input.barbershopid]
      );
      await insertCard(
        {
          ...base, cardid, status: "ACTIVE", asaas_card_token: token.creditCardToken,
          brand: token.creditCardBrand ?? null, last4: token.creditCardNumber ?? last4, error_code: null, error_message: null,
        },
        tx
      );
    });

    const rows: any = await db.query(`SELECT * FROM payment_card WHERE cardid = ?`, [cardid]);
    return new PaymentCard(rows[0]);
  }
}

async function insertCard(row: Record<string, unknown>, q: { query: (sql: string, params?: any[]) => Promise<any> } = db): Promise<void> {
  const full = { cardid: randomUUID().slice(0, 30), ...row };
  const cols = Object.keys(full);
  await q.query(
    `INSERT INTO payment_card (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
    Object.values(full)
  );
}

/** Erros do Asaas fora da tokenização viram 400/502/503 com mensagem amigável. */
export function toBillingError(err: unknown): unknown {
  if (err instanceof BillingError) return err;
  if (err instanceof AsaasError) {
    if (err.kind === "NOT_CONFIGURED") return new BillingError(503, "PAYMENT_NOT_CONFIGURED", err.message);
    if (err.kind === "HTTP" && err.status === 400 && err.errors[0]?.description) {
      return new BillingError(400, "PAYMENT_DATA_REJECTED", safeMessage(err));
    }
    return new BillingError(502, "PAYMENT_PROVIDER_ERROR", "Não foi possível falar com o meio de pagamento agora. Tente novamente em instantes.");
  }
  return err;
}

export const cardService = new CardService();
