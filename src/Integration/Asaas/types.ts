/**
 * Tipos da API v3 do Asaas (só os campos usados pelo sistema).
 * Referência: https://docs.asaas.com/reference
 */

export type AsaasCycle = 'MONTHLY' | 'YEARLY';

export type AsaasErrorItem = { code: string; description: string };

export type AsaasList<T> = {
  object: 'list';
  hasMore: boolean;
  totalCount: number;
  limit: number;
  offset: number;
  data: T[];
};

/* ---------------------------------- Customer --------------------------------- */

export type AsaasCustomer = {
  id: string;
  name: string;
  email: string | null;
  cpfCnpj: string | null;
  phone: string | null;
  mobilePhone: string | null;
  externalReference: string | null;
  notificationDisabled: boolean;
  deleted: boolean;
};

export type CreateCustomerInput = {
  name: string;
  cpfCnpj: string;
  email?: string;
  phone?: string;
  mobilePhone?: string;
  /** barbershopid: correlaciona o customer com a barbearia. */
  externalReference: string;
};

export type UpdateCustomerInput = Partial<Omit<CreateCustomerInput, 'externalReference'>> & {
  externalReference?: string;
};

/* -------------------------------- Subscription ------------------------------- */

export type AsaasSubscriptionStatus = 'ACTIVE' | 'INACTIVE' | 'EXPIRED';

export type AsaasSubscription = {
  id: string;
  customer: string;
  value: number;
  nextDueDate: string;
  cycle: AsaasCycle;
  billingType: string;
  description: string | null;
  status: AsaasSubscriptionStatus;
  externalReference: string | null;
  deleted: boolean;
};

export type CreateSubscriptionInput = {
  customer: string;
  value: number;
  cycle: AsaasCycle;
  /** "YYYY-MM-DD" */
  nextDueDate: string;
  description?: string;
  /** subscriptionid: correlaciona a assinatura do Asaas com a do sistema. */
  externalReference: string;
};

export type UpdateSubscriptionInput = {
  value?: number;
  cycle?: AsaasCycle;
  /** "YYYY-MM-DD" */
  nextDueDate?: string;
  /** Aplica o novo valor também às cobranças já geradas e ainda não pagas. */
  updatePendingPayments?: boolean;
};

export type DeleteResult = { id: string; deleted: boolean };

/* ---------------------------------- Payment ---------------------------------- */

export type AsaasPaymentStatus =
  | 'PENDING'
  | 'RECEIVED'
  | 'CONFIRMED'
  | 'OVERDUE'
  | 'REFUNDED'
  | 'RECEIVED_IN_CASH'
  | 'REFUND_REQUESTED'
  | 'REFUND_IN_PROGRESS'
  | 'CHARGEBACK_REQUESTED'
  | 'CHARGEBACK_DISPUTE'
  | 'AWAITING_CHARGEBACK_REVERSAL'
  | 'DUNNING_REQUESTED'
  | 'DUNNING_RECEIVED'
  | 'AWAITING_RISK_ANALYSIS'
  | (string & {});

export type AsaasPayment = {
  id: string;
  customer: string;
  subscription: string | null;
  value: number;
  netValue: number | null;
  status: AsaasPaymentStatus;
  billingType: string;
  /** "YYYY-MM-DD" */
  dueDate: string;
  paymentDate: string | null;
  confirmedDate: string | null;
  invoiceUrl: string;
  /** Comprovante de confirmação, recebimento, estorno ou remoção. */
  transactionReceiptUrl?: string | null;
  creditCard?: AsaasCreditCardInfo | null;
  refunds?: unknown[] | null;
  externalReference: string | null;
  deleted: boolean;
};

/* ------------------------------- Cartão de crédito --------------------------- */

export type AsaasCreditCardInfo = {
  /** 4 últimos dígitos. */
  creditCardNumber: string | null;
  creditCardBrand: string | null;
  creditCardToken?: string | null;
};

/** Dados do cartão: existem só na memória, durante a tokenização. Nunca gravar nem logar. */
export type CreditCardData = {
  holderName: string;
  number: string;
  /** "01".."12" */
  expiryMonth: string;
  /** 4 dígitos */
  expiryYear: string;
  ccv: string;
};

export type CreditCardHolderInfo = {
  name: string;
  email: string;
  cpfCnpj: string;
  postalCode: string;
  addressNumber: string;
  phone: string;
};

export type TokenizeCardInput = {
  customer: string;
  creditCard: CreditCardData;
  creditCardHolderInfo: CreditCardHolderInfo;
  /** IP de quem está cadastrando o cartão (nunca o IP do servidor). */
  remoteIp: string;
};

export type AsaasCardToken = {
  creditCardToken: string;
  creditCardBrand: string | null;
  /** 4 últimos dígitos. */
  creditCardNumber: string | null;
};

export type CreateCardPaymentInput = {
  customer: string;
  value: number;
  /** "YYYY-MM-DD" (o cartão é cobrado na hora, independente da data) */
  dueDate: string;
  description?: string;
  /** attemptid da remessa: permite achar a cobrança depois de um timeout. */
  externalReference: string;
  creditCardToken: string;
  remoteIp: string;
};

/* -------------------------------- Notifications ------------------------------ */

export type AsaasNotification = {
  id: string;
  customer: string;
  event: string;
  enabled: boolean;
  scheduleOffset: number;
  emailEnabledForProvider: boolean;
  smsEnabledForProvider: boolean;
  emailEnabledForCustomer: boolean;
  smsEnabledForCustomer: boolean;
  phoneCallEnabledForCustomer: boolean;
  whatsappEnabledForCustomer: boolean;
};

export type NotificationUpdate = { id: string } & Partial<Omit<AsaasNotification, 'id' | 'customer' | 'event'>>;
