import db from '../../src/dbConfig/db';
import { AsaasGateway } from '../../src/Integration/Asaas';
import { CardService } from '../../src/Service/CardService';
import { addDaysToDate, billingDate, computeBillingPeriod } from '../../src/Utils/BillingDates';
import { api, auth, closeDb, login, Owner, PASSWORD, registerOwner, uniqueEmail, uniquePhone, updateSubscription } from '../helpers/api';
import { APPROVED_CARD, AsaasSimulator, REFUSED_CARDS } from '../helpers/asaasSimulator';
import { FakeAsaas } from '../helpers/fakeAsaas';

/** Card 08: POST /subscription/checkout com cartão, fatura própria e cobrança na hora (Asaas simulado). */
describe('checkout com cartão', () => {
  const fake = new FakeAsaas();
  const sim = new AsaasSimulator(fake);
  const CPF = '52998224725';
  const CNPJ = '11222333000181';
  const VISA = '4539656048392220';

  const card = (number = APPROVED_CARD, extra: Record<string, unknown> = {}) => ({
    holderName: 'JOAO DA SILVA', number, expiryMonth: '12', expiryYear: '2030', ccv: '123', ...extra,
  });
  const holder = (extra: Record<string, unknown> = {}) => ({
    name: 'João da Silva', email: 'joao@email.com', cpfCnpj: CPF, postalCode: '01310-100', addressNumber: '150', phone: '(11) 98765-4321', ...extra,
  });
  /** Checkout com o embarque junto. */
  const checkoutWithCard = (owner: Owner, body: Record<string, unknown> = {}) =>
    api().post('/subscription/checkout').set(auth(owner.token))
      .send({ planid: 'plan_pro', cycle: 'MONTHLY', cpfCnpj: CPF, card: card(), holder: holder(), ...body });
  /** Checkout com os dados de pagamento já embarcados. */
  const checkout = (owner: Owner, body: Record<string, unknown> = {}) =>
    api().post('/subscription/checkout').set(auth(owner.token)).send({ planid: 'plan_pro', cycle: 'MONTHLY', ...body });

  const localSub = async (owner: Owner) =>
    ((await db.query(`SELECT * FROM subscription WHERE barbershopid = ?`, [owner.barbershopid])) as any)[0];
  const invoices = async (owner: Owner) =>
    (await db.query(
      `SELECT p.* FROM subscription_payment p JOIN subscription s ON s.subscriptionid = p.subscriptionid
        WHERE s.barbershopid = ? ORDER BY p.created_at, p.paymentid`, [owner.barbershopid]
    )) as any[];
  const attempts = async (paymentid: string) =>
    (await db.query(`SELECT * FROM billing_attempt WHERE paymentid = ? ORDER BY attempt_number`, [paymentid])) as any[];
  const cards = async (owner: Owner) =>
    (await db.query(`SELECT * FROM payment_card WHERE barbershopid = ? ORDER BY created_at`, [owner.barbershopid])) as any[];
  const addBarbers = async (owner: Owner, n: number) => {
    for (let i = 0; i < n; i++) {
      const r = await api().post('/barber').set(auth(owner.token)).send({ username: `Barbeiro ${i}`, email: uniqueEmail('co-b'), password: PASSWORD, phone: uniquePhone() });
      expect(r.status).toBe(201);
    }
  };
  const asaasCalls = () => fake.requests.filter((r) => r.url.startsWith('/v3/'));

  beforeAll(async () => {
    process.env.ASAAS_API_URL = await fake.start();
  });
  beforeEach(() => {
    sim.reset();
    process.env.ASAAS_API_KEY = 'chave_de_teste';
    delete process.env.ASAAS_TIMEOUT_MS;
    delete process.env.ASAAS_CHARGE_TIMEOUT_MS;
    process.env.BILLING_MAX_CARD_SUBMISSIONS_PER_DAY = '5';
    process.env.BILLING_CARD_MIN_INTERVAL_MINUTES = '0';
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await fake.stop();
    await closeDb();
  });

  /* --------------------------------- Aprovado --------------------------------- */

  it('CT01: assinar no trial mantém os dias restantes; ativa na mesma resposta; nada de cartão em log ou banco', async () => {
    const owner = await registerOwner('co-ct01');
    await updateSubscription(owner.barbershopid, `trial_ends_at = '${addDaysToDate(billingDate(), 10)} 23:59:59'`); // 11 dias restantes
    const logs: string[] = [];
    for (const m of ['log', 'info', 'warn', 'error'] as const) {
      jest.spyOn(console, m).mockImplementation((...args: any[]) => { logs.push(args.map(String).join(' ')); });
    }

    const res = await checkoutWithCard(owner);

    const period = computeBillingPeriod(addDaysToDate(billingDate(), 11), 'MONTHLY');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      message: 'Pagamento aprovado. Assinatura ativa.',
      data: { result: 'APPROVED', status: 'active', current_period_end: period.periodEnd, card: { brand: 'MASTERCARD', last4: '8275' } },
    });

    const sub = await localSub(owner);
    expect(sub).toMatchObject({
      status: 'active', planid: 'plan_pro', cycle: 'MONTHLY', price: '89.90', current_period_end: period.periodEnd,
      billing_anchor_day: Number(period.periodStart.slice(8, 10)), cancel_at_period_end: 0,
    });
    expect(sub.sale_date).toBeTruthy();
    expect(sub.first_paid_at).toBeTruthy();

    const [inv] = await invoices(owner);
    expect(inv).toMatchObject({
      origin: 'CHECKOUT', planid: 'plan_pro', cycle: 'MONTHLY', status: 'PAID', value: '89.90', paid_value: '89.90',
      due_date: billingDate(), period_start: period.periodStart, period_end: period.periodEnd,
    });
    expect(Number(inv.net_value)).toBeGreaterThan(0);
    const [a] = await attempts(inv.paymentid);
    expect(a).toMatchObject({ attempt_number: 1, origin: 'CHECKOUT', result: 'APPROVED', card_last4: '8275' });

    // Customer com o CPF da barbearia; IP de quem está na tela na tokenização e na cobrança.
    expect([...sim.customers.values()][0]).toMatchObject({ cpfCnpj: CPF, externalReference: owner.barbershopid });
    expect(((await db.query(`SELECT cpf_cnpj FROM barbershop WHERE barbershopid = ?`, [owner.barbershopid])) as any)[0].cpf_cnpj).toBe(CPF);
    const charge = sim.requestsTo('POST', /^\/v3\/payments$/)[0].body;
    expect(charge).toMatchObject({ billingType: 'CREDIT_CARD', value: 89.9, dueDate: billingDate(), externalReference: a.attemptid });
    expect(charge.remoteIp).toMatch(/^(127\.0\.0\.1|::1)$/);

    // RF09: número, validade e CVV não aparecem no banco nem no log.
    const stored = JSON.stringify({ cards: await cards(owner), attempts: await attempts(inv.paymentid), inv });
    for (const secret of [APPROVED_CARD, '"123"', '2030']) expect(stored).not.toContain(secret);
    expect(logs.join('\n')).not.toContain(APPROVED_CARD);

    // Cache do guard invalidado: o status novo aparece na hora.
    const details = await api().get('/subscription').set(auth(owner.token));
    expect(details.body.data).toMatchObject({ status: 'active', hasAccess: true });
  });

  it('CT02: trial vencido (expired) -> o período começa hoje', async () => {
    const owner = await registerOwner('co-ct02');
    await updateSubscription(owner.barbershopid, `status = 'expired', trial_ends_at = NOW() - INTERVAL 2 DAY`);
    const res = await checkoutWithCard(owner);
    expect(res.status).toBe(200);
    const period = computeBillingPeriod(billingDate(), 'MONTHLY');
    expect((await invoices(owner))[0]).toMatchObject({ period_start: period.periodStart, period_end: period.periodEnd });
    expect(await localSub(owner)).toMatchObject({ status: 'active', current_period_end: period.periodEnd });
  });

  it('CNPJ com máscara é aceito e gravado só com dígitos', async () => {
    const owner = await registerOwner('co-cnpj');
    expect((await checkoutWithCard(owner, { cpfCnpj: '11.222.333/0001-81' })).status).toBe(200);
    expect([...sim.customers.values()][0].cpfCnpj).toBe(CNPJ);
  });

  it('CT15: anual cobra price_yearly à vista e cobre 1 ano', async () => {
    const owner = await registerOwner('co-ct15');
    await updateSubscription(owner.barbershopid, `status = 'expired'`);
    expect((await checkoutWithCard(owner, { cycle: 'YEARLY' })).status).toBe(200);
    const period = computeBillingPeriod(billingDate(), 'YEARLY');
    expect((await invoices(owner))[0]).toMatchObject({ cycle: 'YEARLY', value: '899.00', period_end: period.periodEnd });
    expect(sim.requestsTo('POST', /^\/v3\/payments$/)[0].body.value).toBe(899);
    expect(await localSub(owner)).toMatchObject({ cycle: 'YEARLY', price: '899.00' });
  });

  it('CT16: reajuste do plano não muda o preço contratado', async () => {
    const owner = await registerOwner('co-ct16');
    expect((await checkoutWithCard(owner)).status).toBe(200);
    await db.query(`UPDATE plan SET price_monthly = 99.90 WHERE planid = 'plan_pro'`);
    try {
      expect((await localSub(owner)).price).toBe('89.90');
    } finally {
      await db.query(`UPDATE plan SET price_monthly = 89.90 WHERE planid = 'plan_pro'`);
    }
  });

  it('CT17: com cartão já embarcado, basta plano e ciclo; cobra no cartão embarcado com o IP de quem está na tela', async () => {
    const owner = await registerOwner('co-ct17');
    await new CardService(new AsaasGateway()).saveCard({
      barbershopid: owner.barbershopid, userid: owner.userid, cpfCnpj: CPF, card: card(VISA), holder: holder(), remoteIp: '187.10.10.10',
    });
    const res = await checkout(owner);
    expect(res.status).toBe(200);
    expect(res.body.data.card).toEqual({ brand: 'VISA', last4: '2220' });
    expect(sim.requestsTo('POST', /tokenizeCreditCard/)).toHaveLength(1); // só a do embarque
    expect(sim.requestsTo('POST', /^\/v3\/payments$/)[0].body.remoteIp).not.toBe('187.10.10.10');
  });

  /* --------------------------------- Recusas ---------------------------------- */

  it('CT03: cobrança recusada -> 402 com a mensagem; continua trialing; fatura FAILED; remessa REFUSED; cartão fica ativo', async () => {
    const owner = await registerOwner('co-ct03');
    sim.chargeQueue.push('REFUSED');
    const res = await checkoutWithCard(owner);
    expect(res.status).toBe(402);
    expect(res.body).toMatchObject({ success: false, error: 'PAYMENT_REFUSED', message: expect.stringMatching(/não autorizada/), data: { result: 'REFUSED' } });

    const sub = await localSub(owner);
    expect(sub).toMatchObject({ status: 'trialing', sale_date: null, first_paid_at: null });
    const [inv] = await invoices(owner);
    expect(inv).toMatchObject({ status: 'FAILED', next_attempt_at: null }); // sem retentativa automática no checkout
    expect((await attempts(inv.paymentid))[0]).toMatchObject({ result: 'REFUSED', origin: 'CHECKOUT' });
    expect((await cards(owner)).map((c) => c.status)).toEqual(['ACTIVE']); // decisão: o cartão novo fica ativo
  });

  it('CT04: tentar de novo com o mesmo plano reaproveita a fatura (remessa 2)', async () => {
    const owner = await registerOwner('co-ct04');
    sim.chargeQueue.push('REFUSED');
    expect((await checkoutWithCard(owner)).status).toBe(402);
    const res = await checkoutWithCard(owner, { card: card(VISA) });
    expect(res.status).toBe(200);

    const all = await invoices(owner);
    expect(all).toHaveLength(1);
    expect(all[0].status).toBe('PAID');
    expect((await attempts(all[0].paymentid)).map((a) => [a.attempt_number, a.result, a.card_last4])).toEqual([[1, 'REFUSED', '8275'], [2, 'APPROVED', '2220']]);
    expect((await cards(owner)).map((c) => [c.last4, c.status]).sort()).toEqual([['2220', 'ACTIVE'], ['8275', 'REPLACED']]);
    expect(sim.customers.size).toBe(1);
  });

  it('CT05: nova tentativa com outro plano cancela a fatura anterior (CHECKOUT_REPLACED) e cria outra', async () => {
    const owner = await registerOwner('co-ct05');
    sim.chargeQueue.push('REFUSED');
    expect((await checkoutWithCard(owner)).status).toBe(402);
    expect((await checkout(owner, { planid: 'plan_basico' })).status).toBe(200);

    const all = await invoices(owner);
    const old = all.find((i) => i.status === 'CANCELED');
    const current = all.find((i) => i.status === 'PAID');
    expect(all).toHaveLength(2);
    expect(old).toMatchObject({ planid: 'plan_pro', status: 'CANCELED', cancel_reason: 'CHECKOUT_REPLACED' });
    expect(current).toMatchObject({ planid: 'plan_basico', status: 'PAID', value: '49.90' });
    expect(await localSub(owner)).toMatchObject({ status: 'active', planid: 'plan_basico', price: '49.90' });
  });

  it('mesmo plano, mas o trial venceu entre as tentativas -> o período muda, então cria fatura nova', async () => {
    const owner = await registerOwner('co-period');
    sim.chargeQueue.push('REFUSED');
    expect((await checkoutWithCard(owner)).status).toBe(402);
    await updateSubscription(owner.barbershopid, `status = 'expired', trial_ends_at = NOW() - INTERVAL 1 DAY`);

    expect((await checkout(owner)).status).toBe(200);
    const all = await invoices(owner);
    const old = all.find((i) => i.status === 'CANCELED');
    const current = all.find((i) => i.status === 'PAID');
    expect(all).toHaveLength(2);
    expect(old).toMatchObject({ status: 'CANCELED', cancel_reason: 'CHECKOUT_REPLACED' });
    expect(current).toMatchObject({ status: 'PAID', period_start: `${billingDate()} 00:00:00` });
  });

  it('cartão recusado já na tokenização -> 402 CARD_REJECTED; nenhuma fatura nem cobrança', async () => {
    const owner = await registerOwner('co-tok');
    const res = await checkoutWithCard(owner, { card: card(REFUSED_CARDS[0]) });
    expect(res.status).toBe(402);
    expect(res.body.error).toBe('CARD_REJECTED');
    expect(await invoices(owner)).toHaveLength(0);
    expect(sim.cardPayments()).toHaveLength(0);
    expect((await cards(owner)).map((c) => [c.status, c.last4])).toEqual([['REJECTED', '3151']]);
    expect((await localSub(owner)).status).toBe('trialing');
  });

  it('CT13: limite de cartões por dia vale no checkout -> 429', async () => {
    process.env.BILLING_MAX_CARD_SUBMISSIONS_PER_DAY = '1';
    const owner = await registerOwner('co-ct13');
    sim.chargeQueue.push('REFUSED');
    expect((await checkoutWithCard(owner)).status).toBe(402);
    const res = await checkoutWithCard(owner, { card: card(VISA) });
    expect(res.status).toBe(429);
    expect(res.body.error).toBe('TOO_MANY_CARD_ATTEMPTS');
  });

  /* ------------------------ Análise, timeout e erro do Asaas ------------------------ */

  it('CT06: análise de risco -> 202; status sem mudança; outra tentativa é barrada até a resposta; aprovada depois', async () => {
    const owner = await registerOwner('co-ct06');
    sim.chargeQueue.push('RISK');
    const res = await checkoutWithCard(owner);
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ message: 'Pagamento em análise. Você receberá a confirmação por e-mail: confira seu e-mail.', data: { result: 'PENDING_ANALYSIS', status: 'trialing' } });
    expect((await invoices(owner))[0]).toMatchObject({ status: 'ISSUED', asaas_status: 'AWAITING_RISK_ANALYSIS' });

    // Trocar de plano agora cancelaria uma fatura que ainda pode ser aprovada.
    const blocked = await checkout(owner, { planid: 'plan_premium' });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe('PAYMENT_PROCESSING');
    expect(await invoices(owner)).toHaveLength(1);
    expect(sim.cardPayments()).toHaveLength(1);

    // O Asaas aprova; a próxima tentativa reconcilia, registra o pagamento e não cobra de novo.
    sim.cardPayments()[0].status = 'CONFIRMED';
    const after = await checkout(owner);
    expect(after.status).toBe(409);
    expect(after.body.error).toBe('ALREADY_SUBSCRIBED');
    expect(await localSub(owner)).toMatchObject({ status: 'active', planid: 'plan_pro' });
    expect(sim.cardPayments()).toHaveLength(1);
  });

  it('timeout com cobrança efetivada -> 202 PROCESSING; a próxima tentativa reconcilia sem cobrar de novo', async () => {
    process.env.ASAAS_CHARGE_TIMEOUT_MS = '300';
    const owner = await registerOwner('co-timeout');
    sim.failNext('POST', /^\/v3\/payments$/, 'hang', true);
    const res = await checkoutWithCard(owner);
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ data: { result: 'PROCESSING', status: 'trialing' }, message: expect.stringMatching(/confirmando/) });

    const again = await checkout(owner);
    expect(again.body.error).toBe('ALREADY_SUBSCRIBED');
    expect((await localSub(owner)).status).toBe('active');
    expect(sim.cardPayments()).toHaveLength(1);
    const [inv] = await invoices(owner);
    expect((await attempts(inv.paymentid)).map((a) => [a.result, a.resolved_by])).toEqual([['APPROVED', 'RECONCILIATION']]);
  });

  it('timeout sem cobrança -> 202; a próxima tentativa cobra na remessa 2', async () => {
    process.env.ASAAS_CHARGE_TIMEOUT_MS = '300';
    const owner = await registerOwner('co-timeout2');
    sim.failNext('POST', /^\/v3\/payments$/, 'hang', false);
    expect((await checkoutWithCard(owner)).status).toBe(202);
    const res = await checkout(owner);
    expect(res.status).toBe(200);
    const [inv] = await invoices(owner);
    expect((await attempts(inv.paymentid)).map((a) => a.result)).toEqual(['ERROR', 'APPROVED']);
    expect(sim.cardPayments()).toHaveLength(1);
  });

  it('erro do Asaas (5xx) -> 502; fatura em aberto e assinatura sem mudança (decisão j)', async () => {
    const owner = await registerOwner('co-500');
    sim.chargeQueue.push('ERROR_500');
    const res = await checkoutWithCard(owner);
    expect(res.status).toBe(502);
    expect(res.body.error).toBe('PAYMENT_PROVIDER_ERROR');
    expect((await invoices(owner))[0].status).toBe('ISSUED');
    expect((await localSub(owner)).status).toBe('trialing');
    expect((await checkout(owner)).status).toBe(200); // nova tentativa liberada
  });

  it('sem chave do Asaas -> 503 com mensagem clara, sem tocar no banco', async () => {
    const owner = await registerOwner('co-503');
    process.env.ASAAS_API_KEY = '';
    const res = await checkoutWithCard(owner);
    expect(res.status).toBe(503);
    expect(res.body.error).toBe('PAYMENT_NOT_CONFIGURED');
    expect(await cards(owner)).toHaveLength(0);
  });

  /* ------------------------------ Validação e regras ------------------------------ */

  it.each([
    ['plano inexistente', { planid: 'xxx' }, 'INVALID_PLAN'],
    ['ciclo inválido', { cycle: 'WEEKLY' }, 'INVALID_CYCLE'],
    ['Luhn inválido', { card: card('5263837253278276') }, 'INVALID_PAYMENT_DATA'],
    ['validade passada', { card: card(APPROVED_CARD, { expiryMonth: '01', expiryYear: '2020' }) }, 'INVALID_PAYMENT_DATA'],
    ['CVV com 2 dígitos', { card: card(APPROVED_CARD, { ccv: '12' }) }, 'INVALID_PAYMENT_DATA'],
    ['CEP com 7 dígitos', { holder: holder({ postalCode: '0131010' }) }, 'INVALID_PAYMENT_DATA'],
    ['CPF da barbearia inválido', { cpfCnpj: '11111111111' }, 'INVALID_PAYMENT_DATA'],
    ['CPF do titular inválido', { holder: holder({ cpfCnpj: '11222333000182' }) }, 'INVALID_PAYMENT_DATA'],
    ['cartão sem titular', { holder: undefined }, 'INVALID_PAYMENT_DATA'],
    ['titular sem cartão', { card: undefined }, 'INVALID_PAYMENT_DATA'],
  ])('CT07: %s -> 400 sem chamar o Asaas', async (_name, body, code) => {
    const owner = await registerOwner('co-400');
    const res = await checkoutWithCard(owner, body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(code);
    expect(asaasCalls()).toHaveLength(0);
  });

  it('plano inativo -> 400', async () => {
    const owner = await registerOwner('co-inativo');
    await db.query(`UPDATE plan SET active = 0 WHERE planid = 'plan_basico'`);
    try {
      expect((await checkoutWithCard(owner, { planid: 'plan_basico' })).status).toBe(400);
    } finally {
      await db.query(`UPDATE plan SET active = 1 WHERE planid = 'plan_basico'`);
    }
  });

  it('RF09: JSON inválido com dados de cartão -> 400 sem logar o corpo', async () => {
    const owner = await registerOwner('co-json');
    const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await api().post('/subscription/checkout').set(auth(owner.token)).set('Content-Type', 'application/json')
      .send(`{"planid":"plan_pro","card":{"number":"${APPROVED_CARD}","ccv":"123",}`);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ success: false, message: 'Corpo da requisição inválido.', error: 'INVALID_JSON' });
    expect(JSON.stringify(errors.mock.calls)).not.toContain(APPROVED_CARD);
  });

  it.each(['active', 'past_due'])('CT08: %s -> 409 ALREADY_SUBSCRIBED, sem chamar o Asaas', async (status) => {
    const owner = await registerOwner('co-ct08');
    await updateSubscription(owner.barbershopid, `status = '${status}'`);
    const res = await checkoutWithCard(owner);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('ALREADY_SUBSCRIBED');
    expect(asaasCalls()).toHaveLength(0);
  });

  it('CT09: suspensa com fatura de renovação FAILED -> a antiga vira CANCELED; nova paga; período começa hoje', async () => {
    const owner = await registerOwner('co-ct09');
    expect((await checkoutWithCard(owner)).status).toBe(200);
    const sub = await localSub(owner);
    await db.query(
      `INSERT INTO subscription_payment (paymentid, subscriptionid, origin, planid, cycle, value, status, due_date, period_start, period_end, next_attempt_at)
       VALUES (?, ?, 'RENEWAL', 'plan_pro', 'MONTHLY', 89.90, 'FAILED', ?, ?, ?, NOW())`,
      [`ren-${sub.subscriptionid}`.slice(0, 30), sub.subscriptionid, billingDate(), `${billingDate()} 00:00:00`, `${addDaysToDate(billingDate(), 29)} 23:59:59`]
    );
    await updateSubscription(owner.barbershopid, `status = 'suspended', suspended_at = NOW()`);

    const res = await checkout(owner, { planid: 'plan_premium' });
    expect(res.status).toBe(200);
    const all = await invoices(owner);
    const renewal = all.find((i) => i.origin === 'RENEWAL');
    expect(renewal).toMatchObject({ status: 'CANCELED', cancel_reason: 'CHECKOUT_REPLACED', next_attempt_at: null });
    const period = computeBillingPeriod(billingDate(), 'MONTHLY');
    expect(all.find((i) => i.planid === 'plan_premium')).toMatchObject({ status: 'PAID', period_start: period.periodStart });
    expect(await localSub(owner)).toMatchObject({ status: 'active', planid: 'plan_premium', suspended_at: null, current_period_end: period.periodEnd });
  });

  it('CT10: plano menor que o uso -> 409, sem chamar o Asaas', async () => {
    const owner = await registerOwner('co-ct10');
    await addBarbers(owner, 2); // dono + 2 = 3 profissionais; Básico permite 2
    const res = await checkoutWithCard(owner, { planid: 'plan_basico' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'PLAN_TOO_SMALL', message: 'Desative 1 profissional(is) ou escolha um plano maior.' });
    expect(asaasCalls()).toHaveLength(0);
  });

  it('CT11: cortesia -> 409', async () => {
    const owner = await registerOwner('co-ct11');
    await updateSubscription(owner.barbershopid, `status = 'comped'`);
    const res = await checkoutWithCard(owner);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('COMPED_ACCOUNT');
    expect(asaasCalls()).toHaveLength(0);
  });

  it('CT12: barbeiro recebe 403', async () => {
    const owner = await registerOwner('co-ct12');
    const email = uniqueEmail('co-ct12-b');
    await api().post('/barber').set(auth(owner.token)).send({ username: 'Barbeiro', email, password: PASSWORD, phone: uniquePhone() });
    const barberToken = (await login(email)).body.data.token;
    const res = await api().post('/subscription/checkout').set(auth(barberToken)).send({ planid: 'plan_pro', cycle: 'MONTHLY', cpfCnpj: CPF, card: card(), holder: holder() });
    expect(res.status).toBe(403);
    expect(asaasCalls()).toHaveLength(0);
  });

  it('CT14: dois checkouts ao mesmo tempo -> um processa, o outro 409; uma cobrança só', async () => {
    const owner = await registerOwner('co-ct14');
    fake.delayMs = 150;
    const results = await Promise.all([checkoutWithCard(owner), checkoutWithCard(owner)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409)!.body.error).toBe('CHECKOUT_IN_PROGRESS');
    expect(sim.cardPayments()).toHaveLength(1);
    expect(await invoices(owner)).toHaveLength(1);
  });

  it('CT18: sem dados de pagamento e sem cartão no corpo -> 409 NO_PAYMENT_METHOD', async () => {
    const owner = await registerOwner('co-ct18');
    const res = await checkout(owner);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'NO_PAYMENT_METHOD', message: 'Cadastre os dados de pagamento para assinar.' });
    expect(asaasCalls()).toHaveLength(0);
    expect(await invoices(owner)).toHaveLength(0);
  });
});
