import { AsaasGateway, PaymentGateway } from './AsaasGateway';

export { AsaasClient, configFromEnv, maskSensitive, NOT_CONFIGURED_MESSAGE } from './AsaasClient';
export { AsaasError } from './AsaasError';
export { AsaasGateway } from './AsaasGateway';
export type { PaymentGateway } from './AsaasGateway';
export * from './types';

/** Instância padrão, configurada pelo .env (ASAAS_API_URL, ASAAS_API_KEY). */
export const paymentGateway: PaymentGateway = new AsaasGateway();
