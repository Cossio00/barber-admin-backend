import { AsaasClient, chargeTimeoutFromEnv } from './AsaasClient';
import {
  AsaasCardToken, AsaasCustomer, AsaasList, AsaasNotification, AsaasPayment, AsaasSubscription,
  CreateCardPaymentInput, CreateCustomerInput, CreateSubscriptionInput, DeleteResult, NotificationUpdate,
  TokenizeCardInput, UpdateCustomerInput, UpdateSubscriptionInput,
} from './types';

/**
 * Operações de cobrança usadas pelo sistema. Checkout, webhook, job e cancelamento
 * dependem desta interface (não do Asaas diretamente), o que permite testar com um gateway falso.
 */
export interface PaymentGateway {
  /** true quando a integração está configurada (URL e chave). */
  isConfigured(): boolean;

  createCustomer(input: CreateCustomerInput): Promise<AsaasCustomer>;
  updateCustomer(id: string, data: UpdateCustomerInput): Promise<AsaasCustomer>;
  deleteCustomer(id: string): Promise<DeleteResult>;
  findCustomerByExternalReference(externalReference: string): Promise<AsaasCustomer | null>;
  keepOnlyEmailNotifications(customerId: string): Promise<void>;
  listCustomerNotifications(customerId: string): Promise<AsaasNotification[]>;

  createSubscription(input: CreateSubscriptionInput): Promise<AsaasSubscription>;
  getSubscription(id: string): Promise<AsaasSubscription>;
  findSubscriptionsByExternalReference(externalReference: string): Promise<AsaasSubscription[]>;
  updateSubscription(id: string, data: UpdateSubscriptionInput): Promise<AsaasSubscription>;
  deleteSubscription(id: string): Promise<DeleteResult>;
  listSubscriptionPayments(id: string): Promise<AsaasPayment[]>;

  getPayment(id: string): Promise<AsaasPayment>;
  /** Sem `value`: estorno integral. */
  refundPayment(id: string, value?: number): Promise<AsaasPayment>;

  tokenizeCreditCard(input: TokenizeCardInput): Promise<AsaasCardToken>;
  createCardPayment(input: CreateCardPaymentInput): Promise<AsaasPayment>;
  findPaymentsByExternalReference(externalReference: string): Promise<AsaasPayment[]>;
}

const enc = encodeURIComponent;

export class AsaasGateway implements PaymentGateway {
  constructor(private readonly client: AsaasClient = new AsaasClient()) {}

  isConfigured(): boolean {
    return this.client.isConfigured();
  }

  /* ------------------------------- Customer ------------------------------- */

  createCustomer(input: CreateCustomerInput): Promise<AsaasCustomer> {
    return this.client.request('POST', '/customers', input);
  }

  updateCustomer(id: string, data: UpdateCustomerInput): Promise<AsaasCustomer> {
    return this.client.request('PUT', `/customers/${enc(id)}`, data);
  }

  deleteCustomer(id: string): Promise<DeleteResult> {
    return this.client.request('DELETE', `/customers/${enc(id)}`);
  }

  /**
   * O Asaas aceita customers duplicados. Antes de criar (ou depois de um timeout num POST),
   * procure pelo barbershopid para reaproveitar o que já existe.
   */
  async findCustomerByExternalReference(externalReference: string): Promise<AsaasCustomer | null> {
    const list = await this.client.request<AsaasList<AsaasCustomer>>(
      'GET', `/customers?externalReference=${enc(externalReference)}&limit=1`
    );
    return list.data.find((c) => !c.deleted) ?? null;
  }

  async listCustomerNotifications(customerId: string): Promise<AsaasNotification[]> {
    const list = await this.client.request<AsaasList<AsaasNotification>>('GET', `/customers/${enc(customerId)}/notifications`);
    return list.data;
  }

  /**
   * Decisão de negócio: o Asaas avisa o cliente só por e-mail (SMS, WhatsApp e ligação têm custo).
   * Mantém o `enabled` de cada evento como o Asaas definiu e mexe apenas nos canais do cliente.
   */
  async keepOnlyEmailNotifications(customerId: string): Promise<void> {
    const notifications = await this.listCustomerNotifications(customerId);
    if (notifications.length === 0) return;

    const updates: NotificationUpdate[] = notifications.map((n) => ({
      id: n.id,
      enabled: n.enabled,
      emailEnabledForCustomer: true,
      smsEnabledForCustomer: false,
      whatsappEnabledForCustomer: false,
      phoneCallEnabledForCustomer: false,
    }));
    await this.client.request('PUT', '/notifications/batch', { customer: customerId, notifications: updates });
  }

  /* ----------------------------- Subscription ----------------------------- */

  createSubscription(input: CreateSubscriptionInput): Promise<AsaasSubscription> {
    return this.client.request('POST', '/subscriptions', { ...input, billingType: 'CREDIT_CARD' });
  }

  getSubscription(id: string): Promise<AsaasSubscription> {
    return this.client.request('GET', `/subscriptions/${enc(id)}`);
  }

  /**
   * Assinaturas (não excluídas) com o externalReference informado (o subscriptionid local).
   * Usado para achar uma assinatura criada por um POST que deu timeout.
   */
  async findSubscriptionsByExternalReference(externalReference: string): Promise<AsaasSubscription[]> {
    const list = await this.client.request<AsaasList<AsaasSubscription>>(
      'GET', `/subscriptions?externalReference=${enc(externalReference)}&limit=100`
    );
    return list.data.filter((s) => !s.deleted);
  }

  updateSubscription(id: string, data: UpdateSubscriptionInput): Promise<AsaasSubscription> {
    return this.client.request('PUT', `/subscriptions/${enc(id)}`, data);
  }

  deleteSubscription(id: string): Promise<DeleteResult> {
    return this.client.request('DELETE', `/subscriptions/${enc(id)}`);
  }

  async listSubscriptionPayments(id: string): Promise<AsaasPayment[]> {
    const list = await this.client.request<AsaasList<AsaasPayment>>('GET', `/subscriptions/${enc(id)}/payments`);
    return list.data;
  }

  /* -------------------------------- Payment ------------------------------- */

  getPayment(id: string): Promise<AsaasPayment> {
    return this.client.request('GET', `/payments/${enc(id)}`);
  }

  /**
   * Estorno. Sem `value`, integral (arrependimento, card 12).
   * Atenção (sandbox): estorno parcial só é aceito a partir do dia seguinte à cobrança.
   */
  refundPayment(id: string, value?: number): Promise<AsaasPayment> {
    return this.client.request('POST', `/payments/${enc(id)}/refund`, value === undefined ? {} : { value });
  }

  /* ---------------------------- Cartão de crédito ---------------------------- */

  /**
   * Gera o token do cartão, ligado ao customer. Os dados do cartão só passam por aqui:
   * o AsaasClient nunca loga corpo de requisição.
   */
  tokenizeCreditCard(input: TokenizeCardInput): Promise<AsaasCardToken> {
    return this.client.request('POST', '/creditCard/tokenizeCreditCard', input, { timeoutMs: chargeTimeoutFromEnv() });
  }

  /**
   * Cobra o cartão tokenizado na hora. Aprovada: status CONFIRMED. Em análise: AWAITING_RISK_ANALYSIS.
   * Recusada: HTTP 400 e o Asaas NÃO persiste a cobrança.
   */
  createCardPayment(input: CreateCardPaymentInput): Promise<AsaasPayment> {
    return this.client.request('POST', '/payments', { ...input, billingType: 'CREDIT_CARD' }, { timeoutMs: chargeTimeoutFromEnv() });
  }

  /** Cobranças com o externalReference informado (o attemptid da remessa). */
  async findPaymentsByExternalReference(externalReference: string): Promise<AsaasPayment[]> {
    const list = await this.client.request<AsaasList<AsaasPayment>>(
      'GET', `/payments?externalReference=${enc(externalReference)}&limit=100`
    );
    return list.data.filter((p) => !p.deleted);
  }
}
