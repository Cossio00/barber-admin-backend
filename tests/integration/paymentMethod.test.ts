import { randomUUID } from 'crypto';
import db from '../../src/dbConfig/db';
import { runBillingJob } from '../../src/Jobs/BillingJob';
import { addDaysToDate, billingDate, computeBillingPeriod } from '../../src/Utils/BillingDates';
import { api, auth, closeDb, login, Owner, PASSWORD, registerOwner, uniqueEmail, uniquePhone, updateSubscription } from '../helpers/api';
import { APPROVED_CARD, AsaasSimulator, REFUSED_CARDS } from '../helpers/asaasSimulator';
import { FakeAsaas } from '../helpers/fakeAsaas';

/** Card 11: GET/PUT /billing/payment-method (embarque e troca de cartão). */
describe('dados de pagamento', () => {
  const fake = new FakeAsaas();
  const sim = new AsaasSimulator(fake);
  const CPF = '52998224725';
  const VISA = '4539656048392220';
  const today = () => billingDate();

  const body = (number = APPROVED_CARD, extra: Record<string, unknown> = {}) => ({
    cpfCnpj: CPF,
    card: { holderName: 'JOAO DA SILVA', number, expiryMonth: '12', expiryYear: '2030', ccv: '123' },
    holder: { name: 'João da Silva', email: 'joao@email.com', cpfCnpj: CPF, postalCode: '01310-100', addressNumber: '150', phone: '(11) 98765-4321' },
    ...extra,
  });
  const put = (owner: Owner, b: Record<string, unknown> = body()) => api().put('/billing/payment-method').set(auth(owner.token)).send(b);
  const get = (owner: Owner) => api().get('/billing/payment-method').set(auth(owner.token));

  const sub = async (owner: Owner) => ((await db.query(`SELECT * FROM subscription WHERE barbershopid = ?`, [owner.barbershopid])) as any)[0];
  const cards = async (owner: Owner) => (await db.query(`SELECT * FROM payment_card WHERE barbershopid = ? ORDER BY created_at, status`, [owner.barbershopid])) as any[];
  const attemptsOf = async (paymentid: string) => (await db.query(`SELECT * FROM billing_attempt WHERE paymentid = ? ORDER BY attempt_number`, [paymentid])) as any[];
  const invoice = async (paymentid: string) => ((await db.query(`SELECT * FROM subscription_payment WHERE paymentid = ?`, [paymentid])) as any)[0];

  /** Assinatura ativa (cartão já embarcado) com a renovação de hoje em aberto. */
  async function withRenewal(tag: string, opts: { status: string; invoiceStatus: string; nextAttempt?: string | null }) {
    const owner = await registerOwner(tag);
    expect((await put(owner)).status).toBe(200);
    const s = await sub(owner);
    const period = computeBillingPeriod(today(), 'MONTHLY');
    const paymentid = randomUUID().slice(0, 30);
    await db.query(
      `INSERT INTO subscription_payment (paymentid, subscriptionid, origin, planid, cycle, value, status, due_date, period_start, period_end, next_attempt_at)
       VALUES (?, ?, 'RENEWAL', 'plan_pro', 'MONTHLY', 89.90, ?, ?, ?, ?, ?)`,
      [paymentid, s.subscriptionid, opts.invoiceStatus, today(), period.periodStart, period.periodEnd, opts.nextAttempt ?? null]
    );
    await updateSubscription(owner.barbershopid,
      `status = '${opts.status}', planid = 'plan_pro', price = 89.90, current_period_end = '${addDaysToDate(today(), -1)} 23:59:59',
       sale_date = '2026-11-01 10:00:00', first_paid_at = '2026-11-01 10:00:00', billing_anchor_day = ${Number(today().slice(8, 10))}
       ${opts.status === 'suspended' ? ", suspended_at = NOW()" : ''}${opts.status === 'past_due' ? ", past_due_since = NOW()" : ''}`);
    return { owner, paymentid, period };
  }

  beforeAll(async () => {
    process.env.ASAAS_API_URL = await fake.start();
  });
  beforeEach(() => {
    sim.reset();
    process.env.ASAAS_API_KEY = 'chave_de_teste';
    process.env.BILLING_MAX_CARD_SUBMISSIONS_PER_DAY = '5';
    process.env.BILLING_CARD_MIN_INTERVAL_MINUTES = '0';
    for (const m of ['warn', 'info'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await fake.stop();
    await closeDb();
  });

  it('CT01: barbearia nova -> data null', async () => {
    const owner = await registerOwner('pm-ct01');
    const res = await get(owner);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, message: 'Dados de pagamento', data: null });
  });

  it('CT02/CT03: embarque no trial sem cobrar; GET mostra cartão e titular, sem token nem ids do Asaas', async () => {
    const owner = await registerOwner('pm-ct02');
    const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await put(owner);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ message: 'Dados de pagamento atualizados.', data: { charge: null, status: 'trialing' } });
    expect(sim.cardPayments()).toHaveLength(0);
    expect(await cards(owner)).toMatchObject([{ status: 'ACTIVE', created_by: owner.userid, holder_full_name: 'João da Silva' }]);

    const got = await get(owner);
    expect(got.body.data).toEqual({
      brand: 'MASTERCARD', last4: '8275', holder_name: 'JOAO DA SILVA',
      holder: { name: 'João da Silva', email: 'joao@email.com', cpfCnpj: CPF, postalCode: '01310100', addressNumber: '150', phone: '11987654321' },
      created_at: expect.any(String), cpf_cnpj: CPF, created_by: 'Dono pm-ct02',
    });
    expect(res.body.data.payment_method).toEqual(got.body.data);
    expect(JSON.stringify(got.body)).not.toMatch(/tok_|cus_|asaas|cardid/i);
    expect(JSON.stringify(errors.mock.calls)).not.toContain(APPROVED_CARD);
  });

  it('CT04: trocar o cartão em dia -> anterior REPLACED, novo ACTIVE, nenhuma cobrança', async () => {
    const owner = await registerOwner('pm-ct04');
    await put(owner);
    const res = await put(owner, body(VISA));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ charge: null, payment_method: { brand: 'VISA', last4: '2220' } });
    expect((await cards(owner)).map((c) => [c.last4, c.status]).sort()).toEqual([['2220', 'ACTIVE'], ['8275', 'REPLACED']]);
    expect(sim.cardPayments()).toHaveLength(0);
  });

  it('renovação ISSUED de assinatura em dia não é antecipada (o job cobra no vencimento)', async () => {
    const { owner, paymentid } = await withRenewal('pm-issued', { status: 'active', invoiceStatus: 'ISSUED', nextAttempt: `${addDaysToDate(today(), 1)} 00:00:00` });
    const res = await put(owner, body(VISA));
    expect(res.body.data.charge).toBeNull();
    expect(await attemptsOf(paymentid)).toHaveLength(0);
  });

  it('CT05: regularizar past_due -> remessa CARD_UPDATE aprovada; fatura PAID; active', async () => {
    const { owner, paymentid, period } = await withRenewal('pm-ct05', { status: 'past_due', invoiceStatus: 'FAILED', nextAttempt: `${addDaysToDate(today(), 1)} 00:00:00` });
    const res = await put(owner, body(VISA));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ message: 'Cartão atualizado e pagamento aprovado.', data: { charge: { result: 'APPROVED' }, status: 'active' } });
    expect(await attemptsOf(paymentid)).toMatchObject([{ origin: 'CARD_UPDATE', result: 'APPROVED', card_last4: '2220' }]);
    expect(await invoice(paymentid)).toMatchObject({ status: 'PAID', next_attempt_at: null });
    expect(await sub(owner)).toMatchObject({ status: 'active', current_period_end: period.periodEnd, past_due_since: null });
    expect(sim.requestsTo('POST', /^\/v3\/payments$/)[0].body.remoteIp).toMatch(/^(127\.0\.0\.1|::1)$/);
    expect((await api().get('/subscription').set(auth(owner.token))).body.data.status).toBe('active'); // cache
  });

  it('CT06: regularizar suspended -> active, período desde o vencimento original', async () => {
    const { owner, paymentid, period } = await withRenewal('pm-ct06', { status: 'suspended', invoiceStatus: 'FAILED' });
    const res = await put(owner, body(VISA));
    expect(res.body.data).toMatchObject({ charge: { result: 'APPROVED' }, status: 'active' });
    expect((await invoice(paymentid)).period_start).toBe(period.periodStart);
    expect(await sub(owner)).toMatchObject({ status: 'active', suspended_at: null, current_period_end: period.periodEnd });
  });

  it('suspensa por erro do Asaas (fatura ainda ISSUED) também é cobrada na troca', async () => {
    const { owner, paymentid } = await withRenewal('pm-issued-susp', { status: 'suspended', invoiceStatus: 'ISSUED' });
    const res = await put(owner, body(VISA));
    expect(res.body.data).toMatchObject({ charge: { result: 'APPROVED' }, status: 'active' });
    expect((await invoice(paymentid)).status).toBe('PAID');
  });

  it('CT07/CT09: cobrança recusada -> 200 REFUSED; cartão novo fica; continua past_due; calendário mantido', async () => {
    const tomorrow = `${addDaysToDate(today(), 1)} 00:00:00`;
    const { owner, paymentid } = await withRenewal('pm-ct07', { status: 'past_due', invoiceStatus: 'FAILED', nextAttempt: tomorrow });
    sim.chargeQueue.push('REFUSED');
    const res = await put(owner, body(VISA));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      message: 'Cartão atualizado, mas o pagamento não foi aprovado.',
      data: { charge: { result: 'REFUSED', message: expect.stringMatching(/não autorizada/) }, status: 'past_due', payment_method: { last4: '2220' } },
    });
    expect((await cards(owner)).find((c) => c.status === 'ACTIVE').last4).toBe('2220');
    expect(await invoice(paymentid)).toMatchObject({ status: 'FAILED', next_attempt_at: tomorrow });
  });

  it('CT08: recusa na tokenização -> 402; dados anteriores mantidos; linha REJECTED', async () => {
    const owner = await registerOwner('pm-ct08');
    await put(owner);
    const res = await put(owner, body(REFUSED_CARDS[1]));
    expect(res.status).toBe(402);
    expect(res.body.error).toBe('CARD_REJECTED');
    expect((await cards(owner)).map((c) => [c.last4, c.status]).sort()).toEqual([['0741', 'REJECTED'], ['8275', 'ACTIVE']]);
    expect((await get(owner)).body.data.last4).toBe('8275');
  });

  it('fatura de checkout com erro não é cobrada aqui (o dono conclui pelo checkout)', async () => {
    const owner = await registerOwner('pm-checkout');
    sim.chargeQueue.push('REFUSED');
    const co = await api().post('/subscription/checkout').set(auth(owner.token)).send({ planid: 'plan_pro', cycle: 'MONTHLY', ...body() });
    expect(co.status).toBe(402);
    const res = await put(owner, body(VISA));
    expect(res.body.data.charge).toBeNull();
    expect(sim.cardPayments()).toHaveLength(0);
  });

  it('cobrança da fatura já em andamento/aguardando resposta -> embarca e devolve PROCESSING', async () => {
    const { owner, paymentid } = await withRenewal('pm-pending', { status: 'past_due', invoiceStatus: 'FAILED' });
    sim.chargeQueue.push('RISK');
    expect((await put(owner, body(VISA))).body.data.charge.result).toBe('PENDING_ANALYSIS');
    const res = await put(owner, body(APPROVED_CARD));
    expect(res.status).toBe(200);
    expect(res.body.data.charge).toMatchObject({ result: 'PROCESSING' });
    expect(await attemptsOf(paymentid)).toHaveLength(1);
  });

  it('erro do Asaas na cobrança -> 200 ERROR; embarque mantido', async () => {
    const { owner } = await withRenewal('pm-error', { status: 'past_due', invoiceStatus: 'FAILED' });
    sim.chargeQueue.push('ERROR_500');
    const res = await put(owner, body(VISA));
    expect(res.status).toBe(200);
    expect(res.body.data.charge).toMatchObject({ result: 'ERROR' });
    expect((await get(owner)).body.data.last4).toBe('2220');
  });

  it('a remessa da troca não muda o calendário do job: a próxima tentativa automática segue a data', async () => {
    const tomorrow = `${addDaysToDate(today(), 1)} 00:00:00`;
    const { owner, paymentid } = await withRenewal('pm-calendar', { status: 'past_due', invoiceStatus: 'FAILED', nextAttempt: tomorrow });
    sim.chargeQueue.push('REFUSED', 'APPROVED');
    await put(owner, body(VISA));
    await runBillingJob({ now: new Date() }); // hoje: ainda não é dia de tentar
    expect(await attemptsOf(paymentid)).toHaveLength(1);
    await runBillingJob({ now: new Date(Date.now() + 24 * 3600_000) });
    expect((await attemptsOf(paymentid)).map((a) => [a.origin, a.result])).toEqual([['CARD_UPDATE', 'REFUSED'], ['SCHEDULED', 'APPROVED']]);
  });

  it.each(['expired', 'canceled'])('%s também pode embarcar (sem cobrança)', async (status) => {
    const owner = await registerOwner(`pm-${status}`);
    await updateSubscription(owner.barbershopid, `status = '${status}'`);
    const res = await put(owner);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ charge: null, status });
  });

  it('CT10: cortesia -> 409', async () => {
    const owner = await registerOwner('pm-ct10');
    await updateSubscription(owner.barbershopid, `status = 'comped'`);
    const res = await put(owner);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('COMPED_ACCOUNT');
  });

  it('CT11: limite diário -> 429', async () => {
    process.env.BILLING_MAX_CARD_SUBMISSIONS_PER_DAY = '2';
    const owner = await registerOwner('pm-ct11');
    expect((await put(owner)).status).toBe(200);
    expect((await put(owner, body(VISA))).status).toBe(200);
    const res = await put(owner);
    expect(res.status).toBe(429);
    expect(res.body.error).toBe('TOO_MANY_CARD_ATTEMPTS');
  });

  it('CT12: barbeiro recebe 403 no GET e no PUT', async () => {
    const owner = await registerOwner('pm-ct12');
    const email = uniqueEmail('pm-ct12-b');
    await api().post('/barber').set(auth(owner.token)).send({ username: 'Barbeiro', email, password: PASSWORD, phone: uniquePhone() });
    const token = (await login(email)).body.data.token;
    expect((await api().get('/billing/payment-method').set(auth(token))).status).toBe(403);
    expect((await api().put('/billing/payment-method').set(auth(token)).send(body())).status).toBe(403);
    expect(fake.requests.filter((r) => r.url.startsWith('/v3/creditCard'))).toHaveLength(0);
  });

  it.each([
    ['Luhn inválido', body('5263837253278276')],
    ['CEP inválido', { ...body(), holder: { ...body().holder, postalCode: '123' } }],
    ['sem titular', { ...body(), holder: undefined }],
    ['CPF inválido', body(APPROVED_CARD, { cpfCnpj: '11111111111' })],
  ])('validação local: %s -> 400 sem chamar o Asaas', async (_n, b) => {
    const owner = await registerOwner('pm-400');
    const res = await put(owner, b as any);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('INVALID_PAYMENT_DATA');
    expect(fake.requests.filter((r) => r.url.startsWith('/v3/'))).toHaveLength(0);
  });

  it('embarque e checkout da mesma barbearia não rodam juntos (lock compartilhado)', async () => {
    const owner = await registerOwner('pm-lock');
    fake.delayMs = 150;
    const [a, b] = await Promise.all([
      put(owner),
      api().post('/subscription/checkout').set(auth(owner.token)).send({ planid: 'plan_pro', cycle: 'MONTHLY', ...body(VISA) }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect([a.body.error, b.body.error]).toContain('CHECKOUT_IN_PROGRESS');
  });

  it('sem chave do Asaas -> 503', async () => {
    const owner = await registerOwner('pm-503');
    process.env.ASAAS_API_KEY = '';
    expect((await put(owner)).status).toBe(503);
  });
});
