/**
 * Smoke test manual contra o SANDBOX do Asaas (card 04, CT01–CT07; card 07, cartão e cobrança).
 *   npm run asaas:smoke
 * Requer ASAAS_API_URL e ASAAS_API_KEY de sandbox no .env. Cria um customer e uma subscription
 * de teste e apaga os dois no final. Recusa rodar contra produção.
 */
import dotenv from 'dotenv';
dotenv.config({ quiet: true });

import { AsaasError, AsaasGateway, NOT_CONFIGURED_MESSAGE } from '../src/Integration/Asaas';
import { billingDate } from '../src/Utils/BillingDates';

const gateway = new AsaasGateway();
let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`);
};

/** CPF válido aleatório (só para o sandbox). */
function randomCpf(): string {
  const n = Array.from({ length: 9 }, () => Math.floor(Math.random() * 10));
  const dv = (base: number[]) => {
    const sum = base.reduce((acc, d, i) => acc + d * (base.length + 1 - i), 0);
    const rest = (sum * 10) % 11;
    return rest === 10 ? 0 : rest;
  };
  n.push(dv(n));
  n.push(dv(n));
  return n.join('');
}

async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
}

async function main() {
  const url = process.env.ASAAS_API_URL || '';
  if (!url.includes('sandbox')) throw new Error(`ASAAS_API_URL não é de sandbox (${url || 'vazia'}). Abortado.`);

  const tag = `smoke-${Date.now()}`;
  let customerId: string | null = null;
  let subscriptionId: string | null = null;

  try {
    // CT01
    const customer = await gateway.createCustomer({ name: `Barbearia Smoke ${tag}`, cpfCnpj: randomCpf(), email: `${tag}@example.com`, mobilePhone: '11987654321', externalReference: tag });
    customerId = customer.id;
    check('CT01 createCustomer -> cus_...', customer.id.startsWith('cus_'), customer.id);

    const found = await gateway.findCustomerByExternalReference(tag);
    check('findCustomerByExternalReference acha o customer pelo barbershopid', found?.id === customer.id);

    await gateway.keepOnlyEmailNotifications(customer.id);
    const notifications = await gateway.listCustomerNotifications(customer.id);
    const onlyEmail = notifications.length > 0 && notifications.every((n) => n.emailEnabledForCustomer && !n.smsEnabledForCustomer && !n.whatsappEnabledForCustomer && !n.phoneCallEnabledForCustomer);
    check('notificações: só e-mail para o cliente', onlyEmail, `${notifications.length} eventos`);

    const updated = await gateway.updateCustomer(customer.id, { name: `Barbearia Smoke ${tag} (editada)` });
    check('updateCustomer', updated.name.endsWith('(editada)'));

    // CT02
    const invalid = await gateway.createCustomer({ name: 'CPF inválido', cpfCnpj: '11111111111', externalReference: `${tag}-invalid` }).catch((e) => e);
    // O sandbox responde CPF inválido com code "invalid_object" e descrição sobre CPF/CNPJ (não "invalid_cpfCnpj").
    const cpfError = invalid instanceof AsaasError && invalid.errors.some((e) => /CPF\/CNPJ/i.test(e.description));
    check('CT02 CPF inválido -> AsaasError 400 com code e description', invalid instanceof AsaasError && invalid.status === 400 && cpfError, invalid instanceof AsaasError ? `${invalid.status} ${invalid.code}: ${invalid.errors[0]?.description}` : String(invalid));

    // CT03
    const unauthorized = await withEnv({ ASAAS_API_KEY: '$aact_hmlg_chave_invalida' }, () => gateway.getSubscription('sub_inexistente').catch((e) => e));
    check('CT03 chave inválida -> AsaasError 401', unauthorized instanceof AsaasError && unauthorized.status === 401, unauthorized instanceof AsaasError ? `${unauthorized.status} ${unauthorized.code ?? ''}` : String(unauthorized));

    // CT04
    const subscription = await gateway.createSubscription({ customer: customer.id, value: 149.9, cycle: 'MONTHLY', nextDueDate: billingDate(), description: 'Barber Admin - Premium (smoke)', externalReference: `${tag}-sub` });
    subscriptionId = subscription.id;
    check('CT04 createSubscription -> sub_... (CREDIT_CARD)', subscription.id.startsWith('sub_') && subscription.billingType === 'CREDIT_CARD', `${subscription.id} ${subscription.status}`);

    const fetched = await gateway.getSubscription(subscription.id);
    check('getSubscription', fetched.id === subscription.id && fetched.externalReference === `${tag}-sub`);

    // CT05
    const payments = await gateway.listSubscriptionPayments(subscription.id);
    const first = payments[0];
    check('CT05 listSubscriptionPayments -> 1ª cobrança com invoiceUrl', !!first?.invoiceUrl, first ? `${first.id} ${first.status} vence ${first.dueDate}` : 'nenhuma cobrança');
    if (first) {
      const payment = await gateway.getPayment(first.id);
      check('getPayment', payment.id === first.id && payment.subscription === subscription.id);
    }

    const changed = await gateway.updateSubscription(subscription.id, { value: 89.9, updatePendingPayments: true });
    check('updateSubscription (valor)', Number(changed.value) === 89.9);

    // CT06 (prazo real de 15 s, host que não responde)
    const started = Date.now();
    const timeout = await withEnv({ ASAAS_API_URL: 'http://10.255.255.1/v3' }, () => gateway.getPayment('pay_x').catch((e) => e));
    const seconds = (Date.now() - started) / 1000;
    // Limite: 15 s nossos; na fase de conexão o fetch do Node corta antes (~10 s). Os dois viram TIMEOUT.
    check('CT06 host sem resposta -> TIMEOUT em até ~15 s', timeout instanceof AsaasError && timeout.kind === 'TIMEOUT' && seconds >= 5 && seconds <= 16, `${timeout?.kind} em ${seconds.toFixed(1)} s`);

    // Card 07: tokenização e cobrança com cartão (cartões de teste oficiais do Asaas)
    const holder = { name: 'Fulano Smoke', email: `${tag}@example.com`, cpfCnpj: customer.cpfCnpj || randomCpf(), postalCode: '01310100', addressNumber: '150', phone: '11987654321' };
    const card = (number: string) => ({ holderName: 'FULANO SMOKE', number, expiryMonth: '12', expiryYear: '2030', ccv: '123' });
    const token = await gateway.tokenizeCreditCard({ customer: customer.id, creditCard: card('5263837253278275'), creditCardHolderInfo: holder, remoteIp: '187.10.10.10' });
    check('card 07: tokenizeCreditCard -> token, bandeira e 4 dígitos', !!token.creditCardToken && token.creditCardNumber === '8275' && token.creditCardBrand === 'MASTERCARD', `${token.creditCardBrand} ${token.creditCardNumber}`);

    const refusedToken = await gateway.tokenizeCreditCard({ customer: customer.id, creditCard: card('5184019740373151'), creditCardHolderInfo: holder, remoteIp: '187.10.10.10' }).catch((e) => e);
    check('card 07: cartão de recusa é recusado já na tokenização (400)', refusedToken instanceof AsaasError && refusedToken.status === 400, refusedToken instanceof AsaasError ? `${refusedToken.code}: ${refusedToken.errors[0]?.description}` : 'aceito');

    const ref = `${tag}-attempt`;
    const charged = await gateway.createCardPayment({ customer: customer.id, value: 5, dueDate: billingDate(), description: 'Barber Admin - smoke', externalReference: ref, creditCardToken: token.creditCardToken, remoteIp: '187.10.10.10' });
    check('card 07: createCardPayment -> CONFIRMED com netValue e comprovante', charged.status === 'CONFIRMED' && Number(charged.netValue) > 0 && !!charged.transactionReceiptUrl, `${charged.status} net ${charged.netValue}`);

    const byRef = await gateway.findPaymentsByExternalReference(ref);
    check('card 07: findPaymentsByExternalReference acha a cobrança pela remessa', byRef.length === 1 && byRef[0].id === charged.id);
    const none = await gateway.findPaymentsByExternalReference(`${tag}-nada`);
    check('card 07: referência sem cobrança -> lista vazia', none.length === 0);

    // O sandbox recusa o estorno nos primeiros instantes após a cobrança ("tente novamente em alguns instantes").
    let refunded: any;
    let waited = 0;
    for (let i = 0; i < 6; i++) {
      refunded = await gateway.refundPayment(charged.id).catch((e) => e);
      if (!(refunded instanceof AsaasError)) break;
      await new Promise((r) => setTimeout(r, 10_000));
      waited += 10;
    }
    check('card 07: estorno integral', !(refunded instanceof AsaasError) && ['REFUNDED', 'REFUND_REQUESTED', 'REFUND_IN_PROGRESS'].includes(String(refunded.status)), refunded instanceof AsaasError ? refunded.message : `${refunded.status} (após ${waited} s)`);

    // CT07
    const notConfigured = await withEnv({ ASAAS_API_KEY: '' }, () => gateway.getPayment('pay_x').catch((e) => e));
    check('CT07 sem chave -> mensagem clara', notConfigured instanceof AsaasError && notConfigured.message === NOT_CONFIGURED_MESSAGE);
  } finally {
    if (subscriptionId) {
      const del = await gateway.deleteSubscription(subscriptionId).catch((e) => e);
      check('limpeza: deleteSubscription', del?.deleted === true);
    }
    if (customerId) {
      const del = await gateway.deleteCustomer(customerId).catch((e) => e);
      check('limpeza: deleteCustomer', del?.deleted === true);
    }
  }

  console.log(failures ? `\n${failures} FALHA(S)` : '\nTODOS PASSARAM');
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error('Erro inesperado:', err instanceof AsaasError ? `${err.kind} ${err.status ?? ''} ${err.message}` : err?.message);
  process.exit(1);
});
