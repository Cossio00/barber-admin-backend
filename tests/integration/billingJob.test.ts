import { randomUUID } from 'crypto';
import db from '../../src/dbConfig/db';
import { AsaasGateway } from '../../src/Integration/Asaas';
import { formatSummary, JobSummary, ROUTINES, runBillingJob } from '../../src/Jobs/BillingJob';
import { routineCron, SCHEDULED_ROUTINES } from '../../src/Jobs/schedule';
import { startBillingScheduler } from '../../src/Jobs/scheduler';
import { BillingEngine } from '../../src/Service/BillingEngine';
import { CardService } from '../../src/Service/CardService';
import { addDaysToDate, billingDate, computeBillingPeriod, toBillingDateTime } from '../../src/Utils/BillingDates';
import { resetRetryScheduleWarning } from '../../src/Utils/RetrySchedule';
import { api, auth, closeDb, Owner, registerOwner, updateSubscription } from '../helpers/api';
import { APPROVED_CARD, AsaasSimulator } from '../helpers/asaasSimulator';
import { FakeAsaas } from '../helpers/fakeAsaas';

/** Card 10: agendador de cobranças, retentativas e transições por tempo. */
describe('agendador de cobranças', () => {
  const fake = new FakeAsaas();
  const sim = new AsaasSimulator(fake);
  const CPF = '52998224725';
  const DAY = 24 * 3600_000;
  const today = () => billingDate();
  /** Job "rodando" daqui a `days` dias, às 08:00 do relógio real + offset. */
  const at = (days = 0) => new Date(Date.now() + days * DAY);
  const run = async (days = 0, extra: Record<string, unknown> = {}) => {
    const r = await runBillingJob({ now: at(days), ...extra });
    if (!r.ran) throw new Error('job não rodou');
    return r.summary;
  };

  const sub = async (owner: Owner) => ((await db.query(`SELECT * FROM subscription WHERE barbershopid = ?`, [owner.barbershopid])) as any)[0];
  const invoices = async (owner: Owner) => (await db.query(
    `SELECT p.* FROM subscription_payment p JOIN subscription s ON s.subscriptionid = p.subscriptionid WHERE s.barbershopid = ? ORDER BY p.period_start`,
    [owner.barbershopid])) as any[];
  const renewal = async (owner: Owner) => (await invoices(owner)).find((i) => i.origin === 'RENEWAL');
  const attemptsOf = async (paymentid: string) => (await db.query(`SELECT * FROM billing_attempt WHERE paymentid = ? ORDER BY attempt_number`, [paymentid])) as any[];

  /** Assinatura ativa com cartão, período terminando ontem (vence hoje). */
  async function activeOwner(tag: string, opts: { withCard?: boolean; set?: string } = {}) {
    const owner = await registerOwner(tag);
    if (opts.withCard !== false) {
      await new CardService(new AsaasGateway()).saveCard({
        barbershopid: owner.barbershopid, userid: owner.userid, cpfCnpj: CPF,
        card: { holderName: 'JOAO', number: APPROVED_CARD, expiryMonth: '12', expiryYear: '2030', ccv: '123' },
        holder: { name: 'João', email: 'joao@email.com', cpfCnpj: CPF, postalCode: '01310100', addressNumber: '1', phone: '11987654321' },
        remoteIp: '187.10.10.10',
      });
    }
    const yesterday = addDaysToDate(today(), -1);
    await updateSubscription(owner.barbershopid,
      `status = 'active', planid = 'plan_pro', cycle = 'MONTHLY', price = 89.90, sale_date = '2026-11-01 10:00:00', first_paid_at = '2026-11-01 10:00:00',
       current_period_end = '${yesterday} 23:59:59', billing_anchor_day = ${Number(today().slice(8, 10))}${opts.set ? `, ${opts.set}` : ''}`);
    return owner;
  }

  beforeAll(async () => {
    process.env.ASAAS_API_URL = await fake.start();
  });
  beforeEach(() => {
    sim.reset();
    process.env.ASAAS_API_KEY = 'chave_de_teste';
    delete process.env.BILLING_RETRY_SCHEDULE;
    delete process.env.BILLING_SUSPENDED_CANCEL_DAYS;
    delete process.env.ASAAS_CHARGE_TIMEOUT_MS;
    resetRetryScheduleWarning();
    for (const m of ['warn', 'info', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await fake.stop();
    await closeDb();
  });

  /* ------------------------------ Renovação ------------------------------ */

  it('CT01: período vencendo hoje -> fatura RENEWAL e 1ª remessa aprovada; o período avança 1 ciclo', async () => {
    const owner = await activeOwner('job-ct01');
    const before = await sub(owner);
    await run();

    const inv = await renewal(owner);
    const period = computeBillingPeriod(today(), 'MONTHLY', Number(today().slice(8, 10)));
    expect(inv).toMatchObject({
      planid: 'plan_pro', cycle: 'MONTHLY', value: '89.90', status: 'PAID', due_date: today(),
      period_start: period.periodStart, period_end: period.periodEnd, next_attempt_at: null,
    });
    expect(await attemptsOf(inv.paymentid)).toMatchObject([{ attempt_number: 1, origin: 'SCHEDULED', result: 'APPROVED' }]);
    expect(await sub(owner)).toMatchObject({ status: 'active', current_period_end: period.periodEnd, sale_date: before.sale_date, billing_anchor_day: before.billing_anchor_day });
  });

  it('CT02/CT03: recusa -> FAILED, past_due e retentativa amanhã na mesma fatura', async () => {
    const owner = await activeOwner('job-ct02');
    sim.chargeQueue.push('REFUSED');
    await run();
    let inv = await renewal(owner);
    expect(inv).toMatchObject({ status: 'FAILED', next_attempt_at: `${addDaysToDate(today(), 1)} 00:00:00` });
    expect((await sub(owner)).status).toBe('past_due');

    sim.chargeQueue.push('REFUSED');
    await run(1);
    inv = await renewal(owner);
    expect((await attemptsOf(inv.paymentid)).map((a) => [a.attempt_number, a.result])).toEqual([[1, 'REFUSED'], [2, 'REFUSED']]);
    expect(inv.next_attempt_at).toBe(`${addDaysToDate(today(), 2)} 00:00:00`);
    expect(await invoices(owner)).toHaveLength(1);
  });

  it('CT04: calendário 0,1 com 2 recusas -> next_attempt_at NULL e suspended', async () => {
    process.env.BILLING_RETRY_SCHEDULE = '0,1';
    const owner = await activeOwner('job-ct04');
    sim.chargeQueue.push('REFUSED', 'REFUSED');
    await run();
    const summary = await run(1);
    const inv = await renewal(owner);
    expect(inv).toMatchObject({ status: 'FAILED', next_attempt_at: null });
    expect(await attemptsOf(inv.paymentid)).toHaveLength(2);
    expect(await sub(owner)).toMatchObject({ status: 'suspended' });
    expect(summary.suspensas).toBeGreaterThanOrEqual(1);

    await run(2); // esgotado: não cobra mais
    expect(await attemptsOf(inv.paymentid)).toHaveLength(2);
  });

  it('calendário espaçado 0,2: depois da 1ª recusa, a próxima é no D+2 (nada no D+1)', async () => {
    process.env.BILLING_RETRY_SCHEDULE = '0,2';
    const owner = await activeOwner('job-spaced');
    sim.chargeQueue.push('REFUSED');
    await run();
    await run(1);
    const inv = await renewal(owner);
    expect(await attemptsOf(inv.paymentid)).toHaveLength(1);
    expect(inv.next_attempt_at).toBe(`${addDaysToDate(today(), 2)} 00:00:00`);
  });

  it('CT05: aprovada na 3ª tentativa -> PAID, active, período a partir do vencimento original', async () => {
    const owner = await activeOwner('job-ct05');
    sim.chargeQueue.push('REFUSED', 'REFUSED', 'APPROVED');
    await run();
    await run(1);
    await run(2);
    const inv = await renewal(owner);
    const period = computeBillingPeriod(today(), 'MONTHLY', Number(today().slice(8, 10)));
    expect(inv).toMatchObject({ status: 'PAID', period_start: period.periodStart, next_attempt_at: null });
    expect((await attemptsOf(inv.paymentid)).map((a) => a.result)).toEqual(['REFUSED', 'REFUSED', 'APPROVED']);
    expect(await sub(owner)).toMatchObject({ status: 'active', current_period_end: period.periodEnd, past_due_since: null });
  });

  it('erro do Asaas não consome tentativa: fatura em aberto, assinatura ativa, retenta amanhã (decisão)', async () => {
    process.env.BILLING_RETRY_SCHEDULE = '0,1';
    const owner = await activeOwner('job-error');
    sim.chargeQueue.push('ERROR_500');
    await run();
    let inv = await renewal(owner);
    expect(inv).toMatchObject({ status: 'ISSUED', next_attempt_at: `${addDaysToDate(today(), 1)} 00:00:00` });
    expect((await sub(owner)).status).toBe('active');

    // D+1 (último dia do calendário): recusa -> calendário esgotado
    sim.chargeQueue.push('REFUSED');
    await run(1);
    inv = await renewal(owner);
    expect((await attemptsOf(inv.paymentid)).map((a) => a.result)).toEqual(['ERROR', 'REFUSED']);
    expect((await sub(owner)).status).toBe('suspended');
  });

  it('erro do Asaas retenta no dia seguinte, mesmo com o calendário espaçado (0,3)', async () => {
    process.env.BILLING_RETRY_SCHEDULE = '0,3';
    const owner = await activeOwner('job-error-spaced');
    sim.chargeQueue.push('ERROR_500', 'REFUSED');
    await run();
    expect((await renewal(owner)).next_attempt_at).toBe(`${addDaysToDate(today(), 1)} 00:00:00`);
    await run(1);
    const inv = await renewal(owner);
    expect((await attemptsOf(inv.paymentid)).map((a) => a.result)).toEqual(['ERROR', 'REFUSED']);
    expect(inv.next_attempt_at).toBe(`${addDaysToDate(today(), 3)} 00:00:00`);
    expect((await sub(owner)).status).toBe('past_due');
  });

  it('erro do Asaas no último dia do calendário -> suspende (o prazo vale)', async () => {
    process.env.BILLING_RETRY_SCHEDULE = '0';
    const owner = await activeOwner('job-error-last');
    sim.chargeQueue.push('ERROR_500');
    await run();
    expect(await renewal(owner)).toMatchObject({ status: 'ISSUED', next_attempt_at: null });
    expect((await sub(owner)).status).toBe('suspended');
  });

  it('sem cartão ativo -> conta como recusa (FAILED, past_due, segue o calendário)', async () => {
    const owner = await activeOwner('job-nocard', { withCard: false });
    await run();
    const inv = await renewal(owner);
    expect(inv).toMatchObject({ status: 'FAILED', next_attempt_at: `${addDaysToDate(today(), 1)} 00:00:00` });
    expect(await attemptsOf(inv.paymentid)).toHaveLength(0);
    expect((await sub(owner)).status).toBe('past_due');
  });

  it('CT07: troca de plano pendente -> fatura com o plano novo; paga, aplica e limpa o pendente', async () => {
    const owner = await activeOwner('job-ct07', { set: `pending_planid = 'plan_basico', price = 49.90` });
    await run();
    expect(await renewal(owner)).toMatchObject({ planid: 'plan_basico', value: '49.90', status: 'PAID' });
    expect(await sub(owner)).toMatchObject({ planid: 'plan_basico', pending_planid: null, price: '49.90' });
  });

  it('CT15: anual -> fatura de 1 ano com o preço anual congelado', async () => {
    const owner = await activeOwner('job-ct15', { set: `cycle = 'YEARLY', price = 850.00` });
    await run();
    const period = computeBillingPeriod(today(), 'YEARLY', Number(today().slice(8, 10)));
    expect(await renewal(owner)).toMatchObject({ cycle: 'YEARLY', value: '850.00', period_end: period.periodEnd, status: 'PAID' });
  });

  it('troca de ciclo pendente (mensal -> anual) -> fatura no novo ciclo', async () => {
    const owner = await activeOwner('job-cycle', { set: `pending_cycle = 'YEARLY', price = 899.00` });
    await run();
    const period = computeBillingPeriod(today(), 'YEARLY', Number(today().slice(8, 10)));
    expect(await renewal(owner)).toMatchObject({ cycle: 'YEARLY', value: '899.00', period_end: period.periodEnd });
    expect(await sub(owner)).toMatchObject({ cycle: 'YEARLY', pending_cycle: null });
  });

  it('período que ainda não acabou não gera fatura', async () => {
    const owner = await activeOwner('job-notyet', { set: `current_period_end = '${today()} 23:59:59'` });
    await run();
    expect(await invoices(owner)).toHaveLength(0);
  });

  it('CT14: cortesia com período vencido -> nada muda', async () => {
    const owner = await activeOwner('job-ct14', { set: `status = 'comped'` });
    const before = await sub(owner);
    await run();
    expect(await invoices(owner)).toHaveLength(0);
    expect(await sub(owner)).toEqual(before);
  });

  it('cortesia com renovação em aberto vencida não é cobrada', async () => {
    const owner = await activeOwner('job-comped-open');
    const s0 = await sub(owner);
    const pid = randomUUID().slice(0, 30);
    await db.query(
      `INSERT INTO subscription_payment (paymentid, subscriptionid, origin, planid, cycle, value, status, due_date, period_start, period_end, next_attempt_at)
       VALUES (?, ?, 'RENEWAL', 'plan_pro', 'MONTHLY', 89.90, 'FAILED', ?, ?, ?, ?)`,
      [pid, s0.subscriptionid, today(), `${today()} 00:00:00`, `${addDaysToDate(today(), 30)} 23:59:59`, `${today()} 00:00:00`]
    );
    await updateSubscription(owner.barbershopid, `status = 'comped'`);
    await run();
    expect(await attemptsOf(pid)).toHaveLength(0);
    expect((await sub(owner)).status).toBe('comped');
  });

  it('período que já tem fatura paga não ganha outra (mesmo com current_period_end atrasado)', async () => {
    const owner = await activeOwner('job-dup-period');
    const s0 = await sub(owner);
    const period = computeBillingPeriod(today(), 'MONTHLY', Number(today().slice(8, 10)));
    await db.query(
      `INSERT INTO subscription_payment (paymentid, subscriptionid, origin, planid, cycle, value, status, due_date, period_start, period_end, paid_at, paid_value)
       VALUES (?, ?, 'RENEWAL', 'plan_pro', 'MONTHLY', 89.90, 'PAID', ?, ?, ?, NOW(), 89.90)`,
      [randomUUID().slice(0, 30), s0.subscriptionid, today(), period.periodStart, period.periodEnd]
    );
    await run();
    expect(await invoices(owner)).toHaveLength(1);
    expect(sim.cardPayments()).toHaveLength(0);
  });

  it('falha no Asaas numa fatura não impede as outras', async () => {
    const a = await activeOwner('job-iso-a');
    const b = await activeOwner('job-iso-b');
    const engine = new BillingEngine(new AsaasGateway());
    const original = engine.charge.bind(engine);
    const aInv = async () => (await renewal(a))?.paymentid;
    jest.spyOn(engine, 'charge').mockImplementation(async (paymentid, origin) => {
      if (paymentid === (await aInv())) throw new Error('falha inesperada');
      return original(paymentid, origin);
    });
    const summary = await run(0, { engine });
    expect(summary.falhas).toBeGreaterThanOrEqual(1);
    expect((await renewal(a)).status).toBe('ISSUED');
    expect((await renewal(b)).status).toBe('PAID');
  });

  /* --------------------------- Transições por tempo --------------------------- */

  it('CT08: trial vencido -> expired; fatura de checkout FAILED vira CANCELED (TRIAL_EXPIRED)', async () => {
    const owner = await registerOwner('job-ct08');
    const s = await sub(owner);
    await updateSubscription(owner.barbershopid, `trial_ends_at = '${addDaysToDate(today(), -1)} 23:59:59'`);
    const pid = randomUUID().slice(0, 30);
    await db.query(
      `INSERT INTO subscription_payment (paymentid, subscriptionid, origin, planid, cycle, value, status, due_date, period_start, period_end)
       VALUES (?, ?, 'CHECKOUT', 'plan_pro', 'MONTHLY', 89.90, 'FAILED', ?, ?, ?)`,
      [pid, s.subscriptionid, today(), `${today()} 00:00:00`, `${addDaysToDate(today(), 30)} 23:59:59`]
    );
    await run();
    expect((await sub(owner)).status).toBe('expired');
    expect((await invoices(owner))[0]).toMatchObject({ status: 'CANCELED', cancel_reason: 'TRIAL_EXPIRED' });
    expect((await api().get('/subscription').set(auth(owner.token))).body.data.status).toBe('expired'); // cache invalidado
  });

  it('D27-m: quem se arrependeu no trial termina canceled, com a data do pedido', async () => {
    const owner = await registerOwner('job-d27m');
    await updateSubscription(owner.barbershopid, `trial_ends_at = '${addDaysToDate(today(), -1)} 23:59:59', canceled_at = '2026-12-01 10:00:00'`);
    expect((await run()).expirados).toBeGreaterThanOrEqual(1);
    expect(await sub(owner)).toMatchObject({ status: 'canceled', canceled_at: '2026-12-01 10:00:00' });
    const data = (await api().get('/subscription').set(auth(owner.token))).body.data;
    expect(data).toMatchObject({ status: 'canceled', access: 'read_only' });
  });

  it('trial vencido com pagamento em análise -> expira, mas a fatura fica em aberto (pode ser aprovada)', async () => {
    const owner = await registerOwner('job-ct08b');
    sim.chargeQueue.push('RISK');
    const res = await api().post('/subscription/checkout').set(auth(owner.token)).send({
      planid: 'plan_pro', cycle: 'MONTHLY', cpfCnpj: CPF,
      card: { holderName: 'JOAO', number: APPROVED_CARD, expiryMonth: '12', expiryYear: '2030', ccv: '123' },
      holder: { name: 'João', email: 'joao@email.com', cpfCnpj: CPF, postalCode: '01310100', addressNumber: '1', phone: '11987654321' },
    });
    expect(res.status).toBe(202);
    await updateSubscription(owner.barbershopid, `trial_ends_at = '${addDaysToDate(today(), -1)} 23:59:59'`);
    await run();
    expect((await sub(owner)).status).toBe('expired');
    expect((await invoices(owner))[0].status).toBe('ISSUED');
  });

  it('fatura de checkout em aberto há mais de 7 dias -> CANCELED (ABANDONED); 6 dias continua', async () => {
    const old = await registerOwner('job-aband');
    const recent = await registerOwner('job-aband2');
    for (const [o, days] of [[old, 8], [recent, 6]] as const) {
      const s = await sub(o);
      await updateSubscription(o.barbershopid, `status = 'expired'`);
      await db.query(
        `INSERT INTO subscription_payment (paymentid, subscriptionid, origin, planid, cycle, value, status, due_date, period_start, period_end)
         VALUES (?, ?, 'CHECKOUT', 'plan_pro', 'MONTHLY', 89.90, 'FAILED', ?, ?, ?)`,
        [randomUUID().slice(0, 30), s.subscriptionid, addDaysToDate(today(), -days), `${today()} 00:00:00`, `${addDaysToDate(today(), 30)} 23:59:59`]
      );
    }
    await run();
    expect((await invoices(old))[0]).toMatchObject({ status: 'CANCELED', cancel_reason: 'ABANDONED' });
    expect((await invoices(recent))[0].status).toBe('FAILED');
  });

  it('CT09: cancelamento agendado com período vencido -> canceled, sem fatura nova', async () => {
    const owner = await activeOwner('job-ct09', { set: `cancel_at_period_end = 1` });
    await run();
    expect((await sub(owner)).status).toBe('canceled');
    expect(await invoices(owner)).toHaveLength(0);
  });

  it('CT10: suspensa há 31 dias -> canceled e fatura CANCELED; há 29 dias continua', async () => {
    const long = await activeOwner('job-ct10');
    const short = await activeOwner('job-ct10b');
    for (const [o, days] of [[long, 31], [short, 29]] as const) {
      const s = await sub(o);
      await db.query(
        `INSERT INTO subscription_payment (paymentid, subscriptionid, origin, planid, cycle, value, status, due_date, period_start, period_end)
         VALUES (?, ?, 'RENEWAL', 'plan_pro', 'MONTHLY', 89.90, 'FAILED', ?, ?, ?)`,
        [randomUUID().slice(0, 30), s.subscriptionid, today(), `${today()} 00:00:00`, `${addDaysToDate(today(), 30)} 23:59:59`]
      );
      await updateSubscription(o.barbershopid, `status = 'suspended', suspended_at = '${toBillingDateTime(new Date(Date.now() - days * DAY))}'`);
    }
    await run();
    expect((await sub(long)).status).toBe('canceled');
    expect((await invoices(long))[0]).toMatchObject({ status: 'CANCELED', cancel_reason: 'SUBSCRIPTION_CANCELED' });
    expect((await sub(short)).status).toBe('suspended');
  });

  it('BILLING_SUSPENDED_CANCEL_DAYS muda o prazo', async () => {
    process.env.BILLING_SUSPENDED_CANCEL_DAYS = '10';
    const owner = await activeOwner('job-days');
    await updateSubscription(owner.barbershopid, `status = 'suspended', suspended_at = '${toBillingDateTime(new Date(Date.now() - 11 * DAY))}'`);
    await run();
    expect((await sub(owner)).status).toBe('canceled');
  });

  /* ---------------------------- Reconciliação ---------------------------- */

  it('CT11: remessa TIMEOUT com a cobrança paga no Asaas -> APPROVED (RECONCILIATION)', async () => {
    process.env.ASAAS_CHARGE_TIMEOUT_MS = '300';
    const owner = await activeOwner('job-ct11', { set: `current_period_end = '${today()} 23:59:59'` });
    const s = await sub(owner);
    const pid = randomUUID().slice(0, 30);
    await db.query(
      `INSERT INTO subscription_payment (paymentid, subscriptionid, origin, planid, cycle, value, status, due_date, period_start, period_end)
       VALUES (?, ?, 'RENEWAL', 'plan_pro', 'MONTHLY', 89.90, 'ISSUED', ?, ?, ?)`,
      [pid, s.subscriptionid, addDaysToDate(today(), 1), `${addDaysToDate(today(), 1)} 00:00:00`, `${addDaysToDate(today(), 31)} 23:59:59`]
    );
    sim.failNext('POST', /^\/v3\/payments$/, 'hang', true);
    expect((await new BillingEngine(new AsaasGateway()).charge(pid, 'SCHEDULED')).result).toBe('TIMEOUT');
    delete process.env.ASAAS_CHARGE_TIMEOUT_MS;

    const summary = await run();
    expect(summary.reconciliadas).toBeGreaterThanOrEqual(1);
    expect((await attemptsOf(pid))[0]).toMatchObject({ result: 'APPROVED', resolved_by: 'RECONCILIATION' });
    expect((await invoices(owner)).find((i) => i.paymentid === pid).status).toBe('PAID');
  });

  it('checkout em análise há mais de 24 h é consultado; há menos de 24 h espera o webhook', async () => {
    const owner = await registerOwner('job-risk');
    sim.chargeQueue.push('RISK');
    const res = await api().post('/subscription/checkout').set(auth(owner.token)).send({
      planid: 'plan_pro', cycle: 'MONTHLY', cpfCnpj: CPF,
      card: { holderName: 'JOAO', number: APPROVED_CARD, expiryMonth: '12', expiryYear: '2030', ccv: '123' },
      holder: { name: 'João', email: 'joao@email.com', cpfCnpj: CPF, postalCode: '01310100', addressNumber: '1', phone: '11987654321' },
    });
    expect(res.status).toBe(202);
    const [inv] = await invoices(owner);
    sim.cardPayments()[0].status = 'CONFIRMED';

    await run();
    expect((await attemptsOf(inv.paymentid))[0].result).toBe('PENDING_ANALYSIS'); // recente: não consulta

    await db.query(`UPDATE billing_attempt SET requested_at = ? WHERE paymentid = ?`, [toBillingDateTime(new Date(Date.now() - 25 * 3600_000)), inv.paymentid]);
    await run();
    expect((await attemptsOf(inv.paymentid))[0]).toMatchObject({ result: 'APPROVED', resolved_by: 'RECONCILIATION' });
    expect((await sub(owner)).status).toBe('active');
  });

  it('renovação em análise: a etapa de cobrança consulta antes e não cobra de novo', async () => {
    const owner = await activeOwner('job-risk-renewal');
    sim.chargeQueue.push('RISK');
    await run();
    const inv = await renewal(owner);
    await run();
    expect(await attemptsOf(inv.paymentid)).toHaveLength(1);
    expect(sim.cardPayments()).toHaveLength(1);
    sim.cardPayments()[0].status = 'CONFIRMED';
    await run();
    expect((await renewal(owner)).status).toBe('PAID');
    expect(sim.cardPayments()).toHaveLength(1);
  });

  it('webhook que falhou há mais de 5 min é reprocessado; com 4 tentativas, não', async () => {
    const ids = { retry: `evt_${randomUUID()}`, giveup: `evt_${randomUUID()}`, fresh: `evt_${randomUUID()}` };
    const insert = (id: string, attempts: number, minutes: number) => db.query(
      `INSERT INTO billing_event (eventid, asaas_event_id, event, payload, error, process_attempts, created_at)
       VALUES (?, ?, 'PAYMENT_CREATED', ?, 'erro anterior', ?, NOW() - INTERVAL ? MINUTE)`,
      [randomUUID().slice(0, 30), id, JSON.stringify({ id, event: 'PAYMENT_CREATED', payment: { id: 'pay_x' } }), attempts, minutes]
    );
    await insert(ids.retry, 1, 10);
    await insert(ids.giveup, 4, 10);
    await insert(ids.fresh, 1, 1);
    const summary = await run();
    const row = async (id: string) => ((await db.query(`SELECT * FROM billing_event WHERE asaas_event_id = ?`, [id])) as any)[0];
    expect(summary.reprocessados).toBeGreaterThanOrEqual(1);
    expect(await row(ids.retry)).toMatchObject({ error: null, process_attempts: 2 });
    expect((await row(ids.retry)).processed_at).toBeTruthy();
    expect((await row(ids.giveup)).processed_at).toBeNull();
    expect((await row(ids.fresh)).processed_at).toBeNull();
  });

  /* ----------------------------- Execução ----------------------------- */

  it('CT12: rodar de novo no mesmo dia não gera nada', async () => {
    const owner = await activeOwner('job-ct12');
    sim.chargeQueue.push('REFUSED');
    await run();
    const before = { inv: await invoices(owner), s: await sub(owner) };
    const second = await run();
    const zeros: Partial<JobSummary> = { faturas: 0, remessas: 0, aprovadas: 0, recusadas: 0, erros: 0, suspensas: 0, expirados: 0, abandonadas: 0, cancelados: 0, reconciliadas: 0, reprocessados: 0, falhas: 0 };
    expect(second).toMatchObject(zeros);
    expect(await invoices(owner)).toEqual(before.inv);
    expect(await sub(owner)).toEqual(before.s);
  });

  it('CT13: execução simultânea -> a segunda sai sem executar', async () => {
    let release!: () => void;
    const holding = db.withLock('billing_job', 0, () => new Promise<void>((r) => { release = r; }));
    await new Promise((r) => setTimeout(r, 50));
    const result = await runBillingJob({ now: at() });
    release();
    await holding;
    expect(result).toEqual({ ran: false, reason: 'LOCKED' });
  });

  it('uma etapa que falha não impede as seguintes', async () => {
    const owner = await activeOwner('job-steps');
    const query = db.query;
    jest.spyOn(db, 'query').mockImplementation(async (sql, params) => {
      if (sql.includes('FROM billing_event')) throw new Error('banco instável'); // etapa 1
      return query(sql, params);
    });
    const summary = await run();
    expect(summary.falhas).toBe(1);
    expect((await renewal(owner)).status).toBe('PAID');
  });

  it('resumo no log (RF06)', async () => {
    const info = jest.spyOn(console, 'info').mockImplementation(() => undefined);
    await run();
    expect(JSON.stringify(info.mock.calls)).toMatch(/\[billing-job\] completo: reprocessados=\d+ reconciliadas=\d+ .*faturas=\d+ remessas=\d+/);
    expect(formatSummary({ faturas: 1 } as any)).toBe('faturas=1');
  });

  /* ----------------------------- Agendamento ----------------------------- */

  it('agenda as duas rotinas com o cron do .env; desligável; cron inválido usa o padrão', () => {
    process.env.BILLING_JOB_ENABLED = 'false';
    expect(startBillingScheduler()).toEqual([]);
    delete process.env.BILLING_JOB_ENABLED;

    const [invoicing, charging] = SCHEDULED_ROUTINES;
    expect([invoicing, charging].map((r) => [r.routine, routineCron(r)])).toEqual([['faturamento', '30 0 * * *'], ['cobranca', '0 3 * * *']]);
    process.env.BILLING_CHARGE_JOB_CRON = 'isso não é cron';
    expect(routineCron(charging)).toBe('0 3 * * *');
    process.env.BILLING_CHARGE_JOB_CRON = '30 7 * * 1-5';
    expect(routineCron(charging)).toBe('30 7 * * 1-5');
    expect(routineCron(invoicing)).toBe('30 0 * * *');
    const tasks = startBillingScheduler();
    expect(tasks).toHaveLength(2);
    tasks.forEach((t) => t.destroy());
    delete process.env.BILLING_CHARGE_JOB_CRON;
  });

  it('D27-d: faturamento gera a fatura sem cobrar; cobrança cobra e não gera', async () => {
    const owner = await activeOwner('job-routines');
    await run(0, { routine: 'cobranca' });
    expect(await renewal(owner)).toBeUndefined();

    await run(0, { routine: 'faturamento' });
    const issued = await renewal(owner);
    expect(issued.status).toBe('ISSUED');
    expect(await attemptsOf(issued.paymentid)).toHaveLength(0);

    await run(0, { routine: 'cobranca' });
    expect((await renewal(owner)).status).toBe('PAID');
  });

  it('D27-d: juntas, as duas rotinas cobrem todas as etapas', () => {
    expect(new Set([...ROUTINES.faturamento, ...ROUTINES.cobranca]).size).toBe(8);
  });

  it('D27-d: a cobrança espera o faturamento terminar em vez de perder o dia', async () => {
    const owner = await activeOwner('job-wait');
    await run(0, { routine: 'faturamento' });
    let release!: () => void;
    const holding = db.withLock('billing_job', 0, () => new Promise<void>((r) => { release = r; }));
    await new Promise((r) => setTimeout(r, 50));
    const charging = run(0, { routine: 'cobranca', waitSeconds: 10 });
    setTimeout(() => release(), 200);
    await Promise.all([holding, charging]);
    expect((await renewal(owner)).status).toBe('PAID');
  });

  it('CT06: calendário inválido avisa já na subida do agendador', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    process.env.BILLING_RETRY_SCHEDULE = '3,1';
    process.env.BILLING_JOB_ENABLED = 'false';
    startBillingScheduler();
    delete process.env.BILLING_JOB_ENABLED;
    expect(JSON.stringify(warn.mock.calls)).toMatch(/BILLING_RETRY_SCHEDULE inválido/);
  });

  /* --------------------- GET /subscription com atraso (card 16) --------------------- */

  describe('GET /subscription explica o atraso (card 16)', () => {
    const details = async (owner: Owner) => (await api().get('/subscription').set(auth(owner.token))).body.data;

    it('em dia: sem billing_issue, sem datas de suspensão', async () => {
      const owner = await activeOwner('job-gi-ok');
      expect(await details(owner)).toMatchObject({ billing_issue: null, suspended_at: null, cancels_at: null });
      await run(); // renovação aprovada
      expect((await details(owner)).billing_issue).toBeNull();
    });

    it('past_due: vencimento, valor, próxima tentativa, prazo e a última recusa', async () => {
      const owner = await activeOwner('job-gi-pd');
      sim.chargeQueue.push('REFUSED');
      await run();
      const d = await details(owner);
      expect(d.status).toBe('past_due');
      expect(d.billing_issue).toEqual({
        due_date: today(),
        value: 89.9,
        next_attempt_at: `${addDaysToDate(today(), 1)} 00:00:00`,
        deadline: addDaysToDate(today(), 6),
        last_failure: {
          result: 'REFUSED',
          message: 'Transação não autorizada. Verifique os dados do cartão de crédito e tente novamente.',
          card_brand: 'MASTERCARD',
          card_last4: APPROVED_CARD.slice(-4),
          attempted_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/),
        },
      });
      expect(d).toMatchObject({ suspended_at: null, cancels_at: null });
    });

    it('o prazo segue BILLING_RETRY_SCHEDULE', async () => {
      process.env.BILLING_RETRY_SCHEDULE = '0,2,5';
      const owner = await activeOwner('job-gi-sched');
      sim.chargeQueue.push('REFUSED');
      await run();
      expect((await details(owner)).billing_issue).toMatchObject({ deadline: addDaysToDate(today(), 5), next_attempt_at: `${addDaysToDate(today(), 2)} 00:00:00` });
    });

    it('suspensa: sem próxima tentativa, com a data em que será cancelada (BILLING_SUSPENDED_CANCEL_DAYS)', async () => {
      process.env.BILLING_RETRY_SCHEDULE = '0,1';
      const owner = await activeOwner('job-gi-susp');
      sim.chargeQueue.push('REFUSED', 'REFUSED');
      await run();
      await run(1);
      const s = await sub(owner);
      let d = await details(owner);
      expect(d.status).toBe('suspended');
      expect(d.suspended_at).toBe(s.suspended_at);
      expect(d.cancels_at).toBe(addDaysToDate(s.suspended_at.slice(0, 10), 30));
      expect(d.billing_issue).toMatchObject({ next_attempt_at: null, deadline: addDaysToDate(today(), 1), last_failure: { result: 'REFUSED' } });
      process.env.BILLING_SUSPENDED_CANCEL_DAYS = '10';
      d = await details(owner);
      expect(d.cancels_at).toBe(addDaysToDate(s.suspended_at.slice(0, 10), 10));
    });

    it('erro do Asaas (assinatura segue ativa) aparece como última falha ERROR', async () => {
      const owner = await activeOwner('job-gi-err');
      sim.chargeQueue.push('ERROR_500');
      await run();
      const d = await details(owner);
      expect(d.status).toBe('active');
      expect(d.billing_issue).toMatchObject({ due_date: today(), last_failure: { result: 'ERROR' } });
    });

    it('com várias falhas, mostra a mais recente', async () => {
      const owner = await activeOwner('job-gi-last');
      sim.chargeQueue.push('ERROR_500', 'REFUSED');
      await run();
      await run(1);
      expect((await details(owner)).billing_issue.last_failure).toMatchObject({ result: 'REFUSED' });
    });

    it('regularizada pela troca de cartão: billing_issue some', async () => {
      const owner = await activeOwner('job-gi-fix');
      sim.chargeQueue.push('REFUSED');
      await run();
      const put = await api().put('/billing/payment-method').set(auth(owner.token)).send({
        cpfCnpj: CPF,
        card: { holderName: 'JOAO', number: APPROVED_CARD, expiryMonth: '12', expiryYear: '2030', ccv: '123' },
        holder: { name: 'João', email: 'joao@email.com', cpfCnpj: CPF, postalCode: '01310100', addressNumber: '1', phone: '11987654321' },
      });
      expect(put.body.data.charge).toMatchObject({ result: 'APPROVED' });
      expect(await details(owner)).toMatchObject({ status: 'active', billing_issue: null });
    });
  });
});
