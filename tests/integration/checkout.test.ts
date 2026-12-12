import db from '../../src/dbConfig/db';
import { invalidateSubscriptionCache } from '../../src/Service/SubscriptionService';
import { addDaysToDate, billingDate, computeBillingPeriod } from '../../src/Utils/BillingDates';
import { api, auth, closeDb, login, Owner, PASSWORD, registerOwner, uniqueEmail, uniquePhone, updateSubscription } from '../helpers/api';
import { AsaasSimulator } from '../helpers/asaasSimulator';
import { FakeAsaas } from '../helpers/fakeAsaas';

/** Card 05: POST /subscription/checkout, de ponta a ponta com o Asaas simulado. */
describe('checkout da assinatura', () => {
  const fake = new FakeAsaas();
  const sim = new AsaasSimulator(fake);
  let baseUrl = '';
  const CPF = '52998224725';
  const CNPJ = '11222333000181';

  const checkout = (owner: Owner, body: Record<string, unknown>) =>
    api().post('/subscription/checkout').set(auth(owner.token)).send({ planid: 'plan_pro', cycle: 'MONTHLY', cpfCnpj: CPF, ...body });
  const localSub = async (owner: Owner) =>
    ((await db.query(`SELECT * FROM subscription WHERE barbershopid = ?`, [owner.barbershopid])) as any)[0];
  const addBarbers = async (owner: Owner, n: number) => {
    for (let i = 0; i < n; i++) {
      const r = await api().post('/barber').set(auth(owner.token)).send({ username: `Barbeiro ${i}`, email: uniqueEmail('co-b'), password: PASSWORD, phone: uniquePhone() });
      expect(r.status).toBe(201);
    }
  };

  beforeAll(async () => {
    baseUrl = await fake.start();
  });

  beforeEach(() => {
    sim.reset();
    process.env.ASAAS_API_URL = baseUrl;
    process.env.ASAAS_API_KEY = 'chave_de_teste';
    delete process.env.ASAAS_TIMEOUT_MS;
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await fake.stop();
    await closeDb();
  });

  it('CT01: checkout em trial cria customer e subscription e devolve a fatura; status local não muda', async () => {
    const owner = await registerOwner('co-ct01');
    const res = await checkout(owner, {});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, message: 'Assinatura criada. Conclua o pagamento.', data: { status: 'trialing' } });
    expect(res.body.data.invoiceUrl).toMatch(/^https:\/\/sandbox\.asaas\.com\/i\//);

    const [customer] = [...sim.customers.values()];
    expect(customer).toMatchObject({ name: 'Barbearia co-ct01', email: owner.email, cpfCnpj: CPF, externalReference: owner.barbershopid });
    expect(customer.mobilePhone).toMatch(/^119\d{8}$/);
    expect(sim.notificationBatches).toHaveLength(1); // só e-mail (card 04)

    const [subscription] = sim.activeSubscriptions();
    const local = await localSub(owner);
    expect(subscription).toMatchObject({ customer: customer.id, value: 89.9, cycle: 'MONTHLY', billingType: 'CREDIT_CARD', nextDueDate: billingDate(), externalReference: local.subscriptionid });
    expect(local).toMatchObject({ status: 'trialing', planid: 'plan_pro', cycle: 'MONTHLY', price: '89.90', asaas_customer_id: customer.id, asaas_subscription_id: subscription.id });

    const payments: any = await db.query(`SELECT * FROM subscription_payment WHERE subscriptionid = ?`, [local.subscriptionid]);
    expect(payments).toHaveLength(1);
    // Card 06: fatura no formato próprio. O 1º período começa no dia seguinte ao fim do trial.
    const start = addDaysToDate(local.trial_ends_at.slice(0, 10), 1);
    const period = computeBillingPeriod(start, 'MONTHLY');
    expect(payments[0]).toMatchObject({
      origin: 'CHECKOUT', planid: 'plan_pro', cycle: 'MONTHLY', status: 'ISSUED', asaas_status: 'PENDING',
      value: '89.90', due_date: billingDate(), period_start: period.periodStart, period_end: period.periodEnd,
      paid_at: null, paid_value: null, net_value: null, refunded_value: '0.00', receipt_url: null, cancel_reason: null,
    });

    const shop: any = await db.query(`SELECT cpf_cnpj FROM barbershop WHERE barbershopid = ?`, [owner.barbershopid]);
    expect(shop[0].cpf_cnpj).toBe(CPF);
  });

  it('CT02: trial expirado (somente leitura) também consegue assinar', async () => {
    const owner = await registerOwner('co-ct02');
    await updateSubscription(owner.barbershopid, `status = 'expired'`);
    const res = await checkout(owner, {});
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('expired');
  });

  it.each([
    ['plano inexistente', { planid: 'xxx' }, 'INVALID_PLAN'],
    ['ciclo inválido', { cycle: 'WEEKLY' }, 'INVALID_CYCLE'],
    ['CPF inválido', { cpfCnpj: '11111111111' }, 'INVALID_CPF_CNPJ'],
    ['CNPJ inválido', { cpfCnpj: '11222333000182' }, 'INVALID_CPF_CNPJ'],
    ['documento ausente', { cpfCnpj: undefined }, 'INVALID_CPF_CNPJ'],
  ])('CT03/CT04: %s -> 400 sem chamar o Asaas', async (_name, body, code) => {
    const owner = await registerOwner('co-400');
    const res = await checkout(owner, body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(code);
    expect(fake.requests).toHaveLength(0);
  });

  it('plano inativo -> 400', async () => {
    const owner = await registerOwner('co-inativo');
    await db.query(`UPDATE plan SET active = 0 WHERE planid = 'plan_basico'`);
    try {
      expect((await checkout(owner, { planid: 'plan_basico' })).status).toBe(400);
    } finally {
      await db.query(`UPDATE plan SET active = 1 WHERE planid = 'plan_basico'`);
    }
  });

  it('CNPJ válido e com máscara é aceito e gravado só com dígitos', async () => {
    const owner = await registerOwner('co-cnpj');
    const res = await checkout(owner, { cpfCnpj: '11.222.333/0001-81' });
    expect(res.status).toBe(200);
    expect([...sim.customers.values()][0].cpfCnpj).toBe(CNPJ);
  });

  it('CT05: barbeiro recebe 403', async () => {
    const owner = await registerOwner('co-ct05');
    const email = uniqueEmail('co-ct05-b');
    await api().post('/barber').set(auth(owner.token)).send({ username: 'Barbeiro', email, password: PASSWORD, phone: uniquePhone() });
    const barberToken = (await login(email)).body.data.token;
    const res = await api().post('/subscription/checkout').set(auth(barberToken)).send({ planid: 'plan_pro', cycle: 'MONTHLY', cpfCnpj: CPF });
    expect(res.status).toBe(403);
    expect(res.body.message).not.toMatch(/token/i);
    expect(fake.requests).toHaveLength(0);
  });

  it('CT06: repetir antes de pagar remove a assinatura anterior no Asaas e não duplica o customer', async () => {
    const owner = await registerOwner('co-ct06');
    expect((await checkout(owner, {})).status).toBe(200);
    const first = (await localSub(owner)).asaas_subscription_id;

    expect((await checkout(owner, { planid: 'plan_premium' })).status).toBe(200);
    const local = await localSub(owner);

    expect(sim.subscriptions.get(first)!.deleted).toBe(true);
    expect(sim.activeSubscriptions()).toHaveLength(1);
    expect(sim.activeSubscriptions()[0]).toMatchObject({ id: local.asaas_subscription_id, value: 149.9 });
    expect(sim.customers.size).toBe(1);
    expect(local).toMatchObject({ planid: 'plan_premium', price: '149.90' });

    // Card 06: só uma fatura em aberto; a da tentativa anterior fica cancelada como substituída.
    const invoices: any = await db.query(
      `SELECT planid, status, cancel_reason FROM subscription_payment WHERE subscriptionid = ? ORDER BY created_at, status`,
      [local.subscriptionid]
    );
    expect(invoices).toHaveLength(2);
    expect(invoices).toEqual(expect.arrayContaining([
      { planid: 'plan_pro', status: 'CANCELED', cancel_reason: 'CHECKOUT_REPLACED' },
      { planid: 'plan_premium', status: 'ISSUED', cancel_reason: null },
    ]));
  });

  it('card 06: sem trial vigente, o 1º período começa hoje', async () => {
    const owner = await registerOwner('co-period-today');
    await updateSubscription(owner.barbershopid, `status = 'expired', trial_ends_at = NOW() - INTERVAL 2 DAY`);
    invalidateSubscriptionCache(owner.barbershopid);
    expect((await checkout(owner, { cycle: 'YEARLY' })).status).toBe(200);
    const local = await localSub(owner);
    const [invoice]: any = await db.query(`SELECT * FROM subscription_payment WHERE subscriptionid = ?`, [local.subscriptionid]);
    const period = computeBillingPeriod(billingDate(), 'YEARLY');
    expect(invoice).toMatchObject({ cycle: 'YEARLY', value: '899.00', period_start: period.periodStart, period_end: period.periodEnd });
  });

  it.each(['active', 'past_due'])('CT07: status %s -> 409 (usar troca de plano)', async (status) => {
    const owner = await registerOwner(`co-ct07-${status}`);
    await updateSubscription(owner.barbershopid, `status = '${status}'`);
    const res = await checkout(owner, {});
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('ALREADY_SUBSCRIBED');
    expect(fake.requests).toHaveLength(0);
  });

  it('CT08: Asaas fora do ar -> 502 sem alterar a assinatura local', async () => {
    const owner = await registerOwner('co-ct08');
    const before = await localSub(owner);
    process.env.ASAAS_API_URL = 'http://127.0.0.1:9/v3';
    const res = await checkout(owner, {});
    expect(res.status).toBe(502);
    expect(res.body.error).toBe('PAYMENT_PROVIDER_ERROR');
    const after = await localSub(owner);
    expect(after).toMatchObject({ asaas_subscription_id: null, asaas_customer_id: null, planid: before.planid, price: before.price });
  });

  it('sem chave do Asaas -> 503 com mensagem clara', async () => {
    const owner = await registerOwner('co-503');
    process.env.ASAAS_API_KEY = '';
    const res = await checkout(owner, {});
    expect(res.status).toBe(503);
    expect(res.body.message).toBe('Integração de pagamento não configurada');
  });

  it('CT09: ciclo anual usa price_yearly, à vista', async () => {
    const owner = await registerOwner('co-ct09');
    expect((await checkout(owner, { cycle: 'YEARLY' })).status).toBe(200);
    expect(sim.activeSubscriptions()[0]).toMatchObject({ cycle: 'YEARLY', value: 899 });
    expect(await localSub(owner)).toMatchObject({ cycle: 'YEARLY', price: '899.00' });
  });

  it('CT10: plano menor que o uso -> 409 pedindo para desativar, sem chamar o Asaas', async () => {
    const owner = await registerOwner('co-ct10');
    await addBarbers(owner, 3); // dono + 3 = 4 profissionais
    const res = await checkout(owner, { planid: 'plan_basico' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'PLAN_TOO_SMALL', message: 'Desative 2 profissional(is) ou escolha um plano maior.' });
    expect(fake.requests).toHaveLength(0);
    expect((await checkout(owner, { planid: 'plan_pro' })).status).toBe(200); // Pro (6) cabe
  });

  it('CT11: reajuste do plano não muda o preço contratado', async () => {
    const owner = await registerOwner('co-ct11');
    await checkout(owner, {});
    await db.query(`UPDATE plan SET price_monthly = 99.90 WHERE planid = 'plan_pro'`);
    try {
      expect((await localSub(owner)).price).toBe('89.90');
      expect(sim.activeSubscriptions()[0].value).toBe(89.9);
    } finally {
      await db.query(`UPDATE plan SET price_monthly = 89.90 WHERE planid = 'plan_pro'`);
    }
  });

  it('CT12: conta cortesia -> 409', async () => {
    const owner = await registerOwner('co-ct12');
    await updateSubscription(owner.barbershopid, `status = 'comped'`);
    const res = await checkout(owner, {});
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('COMPED_ACCOUNT');
  });

  it('suspensa (decisão provisória): novo checkout remove a assinatura antiga e cria outra', async () => {
    const owner = await registerOwner('co-susp');
    await checkout(owner, {});
    const old = (await localSub(owner)).asaas_subscription_id;
    await updateSubscription(owner.barbershopid, `status = 'suspended'`);
    const res = await checkout(owner, {});
    expect(res.status).toBe(200);
    expect(sim.subscriptions.get(old)!.deleted).toBe(true);
    expect(sim.activeSubscriptions()).toHaveLength(1);
  });

  it('pagamento confirmado ainda não registrado (webhook a caminho) -> 409 e nada é removido', async () => {
    const owner = await registerOwner('co-paid');
    await checkout(owner, {});
    const old = (await localSub(owner)).asaas_subscription_id;
    [...sim.payments.values()][0].status = 'CONFIRMED';

    const res = await checkout(owner, { planid: 'plan_premium' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('PAYMENT_PROCESSING');
    expect(sim.subscriptions.get(old)!.deleted).toBe(false);
    expect(sim.activeSubscriptions()).toHaveLength(1);
  });

  it('pagamento antigo já registrado como pago não impede o novo checkout', async () => {
    const owner = await registerOwner('co-paid-ok');
    await checkout(owner, {});
    const payment = [...sim.payments.values()][0];
    payment.status = 'RECEIVED';
    await db.query(`UPDATE subscription_payment SET status = 'PAID', asaas_status = 'RECEIVED', paid_at = NOW() WHERE asaas_payment_id = ?`, [payment.id]);
    await updateSubscription(owner.barbershopid, `status = 'canceled'`);
    expect((await checkout(owner, {})).status).toBe(200);
  });

  it('dois checkouts ao mesmo tempo: um passa, o outro recebe 409, e só uma assinatura existe no Asaas', async () => {
    const owner = await registerOwner('co-lock');
    fake.delayMs = 150;
    const results = await Promise.all([checkout(owner, {}), checkout(owner, {})]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409)!.body.error).toBe('CHECKOUT_IN_PROGRESS');
    expect(sim.activeSubscriptions()).toHaveLength(1);
    expect(sim.customers.size).toBe(1);
  });

  it('customer criado numa tentativa anterior (sem id local) é reaproveitado', async () => {
    const owner = await registerOwner('co-reuse');
    sim.customers.set('cus_antigo', { id: 'cus_antigo', name: 'x', cpfCnpj: CPF, externalReference: owner.barbershopid, deleted: false });
    expect((await checkout(owner, {})).status).toBe(200);
    expect(sim.customers.size).toBe(1);
    expect(sim.requestsTo('POST', /\/customers$/)).toHaveLength(0);
    expect((await localSub(owner)).asaas_customer_id).toBe('cus_antigo');
  });

  it('CPF/CNPJ trocado no segundo checkout atualiza o customer no Asaas', async () => {
    const owner = await registerOwner('co-doc');
    await checkout(owner, {});
    await checkout(owner, { cpfCnpj: CNPJ });
    expect(sim.requestsTo('PUT', /\/customers\/cus_/)).toHaveLength(1);
    expect([...sim.customers.values()][0].cpfCnpj).toBe(CNPJ);
  });

  it('timeout ao criar a assinatura: a que o Asaas criou é encontrada e removida; 502', async () => {
    const owner = await registerOwner('co-orphan');
    process.env.ASAAS_TIMEOUT_MS = '300';
    sim.failNext('POST', /\/subscriptions$/, 'hang', true); // o Asaas cria, mas a resposta não chega
    const res = await checkout(owner, {});
    expect(res.status).toBe(502);
    expect(sim.subscriptions.size).toBe(1);
    expect(sim.activeSubscriptions()).toHaveLength(0);
    expect((await localSub(owner)).asaas_subscription_id).toBeNull();
  });

  it('fatura gerada com atraso: tenta de novo e devolve o link', async () => {
    const owner = await registerOwner('co-late');
    sim.generatePayments = false;
    sim.failNext('GET', /\/subscriptions\/sub_.*\/payments/, { status: 200, body: { object: 'list', data: [] } });
    const original = sim.activeSubscriptions.bind(sim);
    // na 2ª consulta a cobrança já existe
    setTimeout(() => { const s = original()[0]; if (s) sim.addPaymentFor(s.id, 'PENDING'); }, 300);
    const res = await checkout(owner, {});
    expect(res.status).toBe(200);
    expect(res.body.data.invoiceUrl).toBeTruthy();
  });

  it('Asaas recusa um dado (400) -> 400 com a descrição do Asaas', async () => {
    const owner = await registerOwner('co-asaas400');
    sim.failNext('POST', /\/customers$/, { status: 400, body: { errors: [{ code: 'invalid_email', description: 'O email informado é inválido.' }] } });
    const res = await checkout(owner, {});
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: 'PAYMENT_DATA_REJECTED', message: 'O email informado é inválido.' });
  });

  it('cache do guard é invalidado: a barbearia continua com o acesso calculado do banco', async () => {
    const owner = await registerOwner('co-cache');
    await updateSubscription(owner.barbershopid, `status = 'expired'`);
    await checkout(owner, {});
    await db.query(`UPDATE subscription SET status = 'active' WHERE barbershopid = ?`, [owner.barbershopid]); // como o webhook fará
    invalidateSubscriptionCache(owner.barbershopid);
    expect((await api().post('/category').set(auth(owner.token)).send({ categorydescription: 'Ok', categoryvalue: 1 })).status).toBe(201);
  });
});
