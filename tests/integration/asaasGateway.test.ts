import request from 'supertest';
import app from '../../src/app';
import { AsaasError, AsaasGateway, maskSensitive, NOT_CONFIGURED_MESSAGE } from '../../src/Integration/Asaas';
import { closeDb } from '../helpers/api';
import { FakeAsaas } from '../helpers/fakeAsaas';

/** Card 04: módulo de integração com o Asaas (sem chamar o Asaas real). */
describe('AsaasGateway', () => {
  const fake = new FakeAsaas();
  const gateway = new AsaasGateway();
  const KEY = 'chave_super_secreta_123';
  const CPF = '52998224725';
  let baseUrl = '';
  let logs: string[] = [];
  let spies: jest.SpyInstance[] = [];

  const list = (data: unknown[]) => ({ object: 'list', hasMore: false, totalCount: data.length, limit: 10, offset: 0, data });

  beforeAll(async () => {
    baseUrl = await fake.start();
  });

  beforeEach(() => {
    fake.reset();
    process.env.ASAAS_API_URL = baseUrl;
    process.env.ASAAS_API_KEY = KEY;
    delete process.env.ASAAS_TIMEOUT_MS;
    logs = [];
    spies = (['log', 'warn', 'error', 'info'] as const).map((m) =>
      jest.spyOn(console, m).mockImplementation((...args: any[]) => { logs.push(args.map(String).join(' ')); })
    );
  });

  afterEach(() => spies.forEach((s) => s.mockRestore()));

  afterAll(async () => {
    await fake.stop();
    await closeDb();
  });

  it('RF01/RF02: usa a URL do .env e envia access_token, Content-Type e User-Agent', async () => {
    fake.reply(() => ({ status: 200, body: { id: 'cus_1', name: 'Barbearia', deleted: false } }));
    await gateway.createCustomer({ name: 'Barbearia', cpfCnpj: CPF, email: 'dono@example.com', mobilePhone: '11987654321', externalReference: 'shop-1' });

    const [req] = fake.requests;
    expect(req.method).toBe('POST');
    expect(req.url).toBe('/v3/customers');
    expect(req.headers['access_token']).toBe(KEY);
    expect(req.headers['content-type']).toBe('application/json');
    expect(req.headers['user-agent']).toMatch(/^BarberAdmin\//);
    expect(req.body).toEqual({ name: 'Barbearia', cpfCnpj: CPF, email: 'dono@example.com', mobilePhone: '11987654321', externalReference: 'shop-1' });
  });

  it('RF06: subscription vai como CREDIT_CARD com o externalReference (subscriptionid)', async () => {
    fake.reply(() => ({ status: 200, body: { id: 'sub_1' } }));
    const sub = await gateway.createSubscription({ customer: 'cus_1', value: 149.9, cycle: 'MONTHLY', nextDueDate: '2026-12-12', description: 'Premium', externalReference: 'subscription-1' });
    expect(sub.id).toBe('sub_1');
    expect(fake.requests[0].body).toEqual({
      customer: 'cus_1', value: 149.9, cycle: 'MONTHLY', nextDueDate: '2026-12-12', description: 'Premium', externalReference: 'subscription-1', billingType: 'CREDIT_CARD',
    });
  });

  it.each([
    ['updateCustomer', () => gateway.updateCustomer('cus_1', { name: 'Novo' }), 'PUT', '/v3/customers/cus_1'],
    ['deleteCustomer', () => gateway.deleteCustomer('cus_1'), 'DELETE', '/v3/customers/cus_1'],
    ['getSubscription', () => gateway.getSubscription('sub_1'), 'GET', '/v3/subscriptions/sub_1'],
    ['updateSubscription', () => gateway.updateSubscription('sub_1', { value: 89.9, cycle: 'YEARLY', nextDueDate: '2027-01-10', updatePendingPayments: true }), 'PUT', '/v3/subscriptions/sub_1'],
    ['deleteSubscription', () => gateway.deleteSubscription('sub_1'), 'DELETE', '/v3/subscriptions/sub_1'],
    ['getPayment', () => gateway.getPayment('pay_1'), 'GET', '/v3/payments/pay_1'],
    ['refundPayment', () => gateway.refundPayment('pay_1'), 'POST', '/v3/payments/pay_1/refund'],
  ])('%s chama %s %s', async (_name, call, method, url) => {
    fake.reply(() => ({ status: 200, body: { id: 'x', deleted: true } }));
    await call();
    expect(fake.requests[0]).toMatchObject({ method, url });
  });

  it('listSubscriptionPayments devolve as cobranças com invoiceUrl', async () => {
    fake.reply(() => ({ status: 200, body: list([{ id: 'pay_1', status: 'PENDING', invoiceUrl: 'https://sandbox.asaas.com/i/abc' }]) }));
    const payments = await gateway.listSubscriptionPayments('sub_1');
    expect(fake.requests[0].url).toBe('/v3/subscriptions/sub_1/payments');
    expect(payments[0].invoiceUrl).toContain('/i/');
  });

  it('findCustomerByExternalReference filtra pelo barbershopid e ignora customer excluído', async () => {
    fake.reply(() => ({ status: 200, body: list([{ id: 'cus_old', deleted: true }]) }));
    expect(await gateway.findCustomerByExternalReference('shop 1')).toBeNull();
    expect(fake.requests[0].url).toBe('/v3/customers?externalReference=shop%201&limit=1');

    fake.reply(() => ({ status: 200, body: list([{ id: 'cus_ok', deleted: false }]) }));
    expect((await gateway.findCustomerByExternalReference('shop-1'))?.id).toBe('cus_ok');
  });

  it('keepOnlyEmailNotifications: só e-mail para o cliente, preservando enabled de cada evento', async () => {
    fake.reply((req) => req.method === 'GET'
      ? { status: 200, body: list([
          { id: 'not_1', customer: 'cus_1', event: 'PAYMENT_CREATED', enabled: true, smsEnabledForCustomer: true, whatsappEnabledForCustomer: true },
          { id: 'not_2', customer: 'cus_1', event: 'PAYMENT_UPDATED', enabled: false, smsEnabledForCustomer: true },
        ]) }
      : { status: 200, body: list([]) });

    await gateway.keepOnlyEmailNotifications('cus_1');

    expect(fake.requests.map((r) => `${r.method} ${r.url}`)).toEqual(['GET /v3/customers/cus_1/notifications', 'PUT /v3/notifications/batch']);
    expect(fake.requests[1].body).toEqual({
      customer: 'cus_1',
      notifications: [
        { id: 'not_1', enabled: true, emailEnabledForCustomer: true, smsEnabledForCustomer: false, whatsappEnabledForCustomer: false, phoneCallEnabledForCustomer: false },
        { id: 'not_2', enabled: false, emailEnabledForCustomer: true, smsEnabledForCustomer: false, whatsappEnabledForCustomer: false, phoneCallEnabledForCustomer: false },
      ],
    });
  });

  it('RF03 (CT02): erro do Asaas chega com status, code e description', async () => {
    // Formato real observado no sandbox: CPF inválido volta como invalid_object.
    fake.reply(() => ({ status: 400, body: { errors: [{ code: 'invalid_object', description: 'O CPF/CNPJ informado é inválido.' }] } }));
    const err: AsaasError = await gateway.createCustomer({ name: 'X', cpfCnpj: '11111111111', externalReference: 'shop-1' }).catch((e) => e);
    expect(err).toBeInstanceOf(AsaasError);
    expect(err).toMatchObject({ kind: 'HTTP', status: 400, code: 'invalid_object', errors: [{ code: 'invalid_object', description: 'O CPF/CNPJ informado é inválido.' }] });
    expect(err.hasCode('invalid_object')).toBe(true);
    expect(err.message).toBe('invalid_object: O CPF/CNPJ informado é inválido.');
  });

  it('CT03: chave inválida -> AsaasError 401, mesmo com corpo vazio', async () => {
    fake.reply(() => ({ status: 401 }));
    const err: AsaasError = await gateway.getSubscription('sub_1').catch((e) => e);
    expect(err).toMatchObject({ kind: 'HTTP', status: 401, errors: [] });
  });

  it('RF04 (CT06): sem resposta dentro do prazo -> TIMEOUT', async () => {
    process.env.ASAAS_TIMEOUT_MS = '300';
    fake.reply(() => 'hang');
    const started = Date.now();
    const err: AsaasError = await gateway.getPayment('pay_1').catch((e) => e);
    const elapsed = Date.now() - started;
    expect(err).toMatchObject({ kind: 'TIMEOUT', status: null });
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(3000);
  });

  it('RF04: headers chegam mas o corpo trava -> TIMEOUT (o prazo cobre a resposta inteira)', async () => {
    process.env.ASAAS_TIMEOUT_MS = '300';
    fake.reply(() => 'hang-body');
    const err: AsaasError = await gateway.getPayment('pay_1').catch((e) => e);
    expect(err).toMatchObject({ kind: 'TIMEOUT' });
  });

  it('resposta 2xx sem corpo não quebra', async () => {
    fake.reply(() => ({ status: 200 }));
    await expect(gateway.deleteSubscription('sub_1')).resolves.toBeNull();
  });

  it('host fora do ar -> NETWORK', async () => {
    process.env.ASAAS_API_URL = 'http://127.0.0.1:9/v3';
    const err: AsaasError = await gateway.getPayment('pay_1').catch((e) => e);
    expect(err).toMatchObject({ kind: 'NETWORK' });
  });

  it('RF07 (CT07): sem chave a API continua no ar e a chamada falha com mensagem clara, sem tocar a rede', async () => {
    process.env.ASAAS_API_KEY = '';
    const err: AsaasError = await gateway.createCustomer({ name: 'X', cpfCnpj: CPF, externalReference: 'shop-1' }).catch((e) => e);
    expect(err).toMatchObject({ kind: 'NOT_CONFIGURED', message: NOT_CONFIGURED_MESSAGE });
    expect(fake.requests).toHaveLength(0);
    expect((await request(app).get('/plans')).status).toBe(401); // servidor responde normalmente
  });

  it('RF05: logs e mensagens de erro não expõem a chave nem o CPF completo', async () => {
    fake.reply(() => ({ status: 400, body: { errors: [{ code: 'invalid_cpfCnpj', description: `O CPF ${CPF} é inválido.` }] } }));
    const err: AsaasError = await gateway.createCustomer({ name: 'Fulano', cpfCnpj: CPF, email: 'fulano@example.com', externalReference: 'shop-1' }).catch((e) => e);
    fake.reply(() => ({ status: 200, body: list([]) }));
    await gateway.findCustomerByExternalReference(CPF);

    const everything = [...logs, err.message].join('\n');
    expect(logs.length).toBeGreaterThan(0);
    expect(everything).not.toContain(KEY);
    expect(everything).not.toContain(CPF);
    expect(everything).not.toContain('fulano@example.com');
    expect(err.message).toContain('***25');
  });

  it('maskSensitive esconde CPF/CNPJ formatados ou não, mas mantém datas e ids', () => {
    expect(maskSensitive('cpf 529.982.247-25 cnpj 11.222.333/0001-81 raw 52998224725')).toBe('cpf ***25 cnpj ***81 raw ***25');
    expect(maskSensitive('vence 2026-12-12 id pay_123456')).toBe('vence 2026-12-12 id pay_123456');
  });
});
