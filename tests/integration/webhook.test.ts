import { randomUUID } from 'crypto';
import db from '../../src/dbConfig/db';
import { AsaasGateway } from '../../src/Integration/Asaas';
import { BillingEngine } from '../../src/Service/BillingEngine';
import { webhookService } from '../../src/Service/WebhookService';
import { addDaysToDate, billingDate } from '../../src/Utils/BillingDates';
import { api, auth, closeDb, Owner, registerOwner, updateSubscription } from '../helpers/api';
import { APPROVED_CARD, AsaasSimulator } from '../helpers/asaasSimulator';
import { FakeAsaas } from '../helpers/fakeAsaas';

/** Card 09: POST /webhooks/asaas (análise de risco, resposta perdida, estornos e chargeback). */
describe('webhook do Asaas', () => {
  const fake = new FakeAsaas();
  const sim = new AsaasSimulator(fake);
  const TOKEN = 'token-de-teste-do-webhook-com-mais-de-32-caracteres';
  const CPF = '52998224725';
  const gateway = new AsaasGateway();
  const engine = new BillingEngine(gateway);

  const send = (body: Record<string, unknown>, token: string | null = TOKEN) => {
    const req = api().post('/webhooks/asaas');
    if (token !== null) req.set('asaas-access-token', token);
    return req.send(body);
  };
  /** Evento no formato documentado pelo Asaas, com a cobrança como está no simulador. */
  const evt = (event: string, payment: Record<string, unknown>, id = `evt_${randomUUID()}`) =>
    ({ id, event, dateCreated: `${billingDate()} 10:00:00`, account: { id: 'acc', ownerId: null }, payment: { object: 'payment', ...JSON.parse(JSON.stringify(payment)) } });

  const checkoutBody = { planid: 'plan_pro', cycle: 'MONTHLY', cpfCnpj: CPF,
    card: { holderName: 'JOAO DA SILVA', number: APPROVED_CARD, expiryMonth: '12', expiryYear: '2030', ccv: '123' },
    holder: { name: 'João da Silva', email: 'joao@email.com', cpfCnpj: CPF, postalCode: '01310100', addressNumber: '150', phone: '11987654321' } };
  const doCheckout = (owner: Owner) => api().post('/subscription/checkout').set(auth(owner.token)).send(checkoutBody);

  const sub = async (owner: Owner) => ((await db.query(`SELECT * FROM subscription WHERE barbershopid = ?`, [owner.barbershopid])) as any)[0];
  const invoices = async (owner: Owner) => (await db.query(
    `SELECT p.* FROM subscription_payment p JOIN subscription s ON s.subscriptionid = p.subscriptionid WHERE s.barbershopid = ?`, [owner.barbershopid])) as any[];
  const attemptsOf = async (paymentid: string) => (await db.query(`SELECT * FROM billing_attempt WHERE paymentid = ? ORDER BY attempt_number`, [paymentid])) as any[];
  const eventRow = async (id: string) => ((await db.query(`SELECT * FROM billing_event WHERE asaas_event_id = ?`, [id])) as any[]);
  const lastPayment = () => sim.cardPayments()[sim.cardPayments().length - 1];

  /** Dono que assinou e pagou no checkout (fatura PAID, assinatura active). */
  async function paidOwner(tag: string) {
    const owner = await registerOwner(tag);
    expect((await doCheckout(owner)).status).toBe(200);
    const [inv] = await invoices(owner);
    return { owner, inv, payment: sim.payments.get(inv.asaas_payment_id)! };
  }

  /** Assinatura ativa com uma renovação em análise de risco. */
  async function renewalInAnalysis(tag: string) {
    const { owner } = await paidOwner(tag);
    const s = await sub(owner);
    const paymentid = randomUUID().slice(0, 30);
    const start = addDaysToDate(s.current_period_end.slice(0, 10), 1);
    await db.query(
      `INSERT INTO subscription_payment (paymentid, subscriptionid, origin, planid, cycle, value, status, due_date, period_start, period_end)
       VALUES (?, ?, 'RENEWAL', 'plan_pro', 'MONTHLY', 89.90, 'ISSUED', ?, ?, ?)`,
      [paymentid, s.subscriptionid, start, `${start} 00:00:00`, `${addDaysToDate(start, 30)} 23:59:59`]
    );
    sim.chargeQueue.push('RISK');
    expect((await engine.charge(paymentid, 'SCHEDULED')).result).toBe('PENDING_ANALYSIS');
    return { owner, paymentid, payment: lastPayment() };
  }

  beforeAll(async () => {
    process.env.ASAAS_API_URL = await fake.start();
  });
  beforeEach(() => {
    sim.reset();
    process.env.ASAAS_API_KEY = 'chave_de_teste';
    process.env.ASAAS_WEBHOOK_TOKEN = TOKEN;
    delete process.env.ASAAS_CHARGE_TIMEOUT_MS;
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'info').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await fake.stop();
    await closeDb();
  });

  /* ------------------------------ Autenticação ------------------------------ */

  it.each([
    ['sem header', null],
    ['token errado', 'token-errado-mas-com-tamanho-suficiente-aaaa'],
    ['token com um caractere a menos', TOKEN.slice(0, -1)],
  ])('CT01: %s -> 401 e nada gravado', async (_name, token) => {
    const body = evt('PAYMENT_CONFIRMED', { id: 'pay_x' });
    const res = await send(body, token);
    expect(res.status).toBe(401);
    expect(await eventRow(body.id)).toHaveLength(0);
  });

  it('CT01: sem ASAAS_WEBHOOK_TOKEN configurado, recusa tudo', async () => {
    delete process.env.ASAAS_WEBHOOK_TOKEN;
    const body = evt('PAYMENT_CONFIRMED', { id: 'pay_x' });
    expect((await send(body, '')).status).toBe(401);
    expect((await send(body, TOKEN)).status).toBe(401);
    expect(await eventRow(body.id)).toHaveLength(0);
  });

  it('evento sem id ou sem nome -> 400', async () => {
    expect((await send({ event: 'PAYMENT_CONFIRMED' })).status).toBe(400);
    expect((await send({ id: 'evt_1' })).status).toBe(400);
  });

  /* --------------------------- Análise de risco e timeout --------------------------- */

  it('CT02: análise aprovada no checkout ativa a assinatura (remessa resolvida pelo WEBHOOK)', async () => {
    const owner = await registerOwner('wh-ct02');
    sim.chargeQueue.push('RISK');
    expect((await doCheckout(owner)).status).toBe(202);
    const payment = lastPayment();
    payment.status = 'CONFIRMED';

    const approved = evt('PAYMENT_APPROVED_BY_RISK_ANALYSIS', payment);
    expect((await send(approved)).status).toBe(200);
    expect((await send(evt('PAYMENT_CONFIRMED', payment))).status).toBe(200);

    const [inv] = await invoices(owner);
    expect(inv).toMatchObject({ status: 'PAID', asaas_payment_id: payment.id, paid_value: '89.90' });
    expect((await attemptsOf(inv.paymentid))[0]).toMatchObject({ result: 'APPROVED', resolved_by: 'WEBHOOK' });
    const s = await sub(owner);
    expect(s).toMatchObject({ status: 'active', current_period_end: inv.period_end });
    expect(s.sale_date).toBeTruthy();
    expect(s.first_paid_at).toBeTruthy();
    const [row] = await eventRow(approved.id);
    expect(row.processed_at).toBeTruthy();
    expect(JSON.stringify(row.payload)).not.toMatch(/creditCardToken|tok_/); // token nunca gravado

    // Cache invalidado: o acesso já reflete a ativação.
    expect((await api().get('/subscription').set(auth(owner.token))).body.data.status).toBe('active');
  });

  it('CT03: análise reprovada na renovação -> remessa REFUSED, fatura FAILED, past_due', async () => {
    const { owner, paymentid, payment } = await renewalInAnalysis('wh-ct03');
    expect((await send(evt('PAYMENT_REPROVED_BY_RISK_ANALYSIS', payment))).status).toBe(200);
    expect((await attemptsOf(paymentid))[0]).toMatchObject({ result: 'REFUSED', resolved_by: 'WEBHOOK', error_code: 'RISK_ANALYSIS_REPROVED' });
    expect((await invoices(owner)).find((i) => i.paymentid === paymentid).status).toBe('FAILED');
    expect((await sub(owner)).status).toBe('past_due');
  });

  it('cobrança removida durante a análise (PAYMENT_DELETED) -> recusa', async () => {
    const { owner, paymentid, payment } = await renewalInAnalysis('wh-deleted');
    expect((await send(evt('PAYMENT_DELETED', { ...payment, deleted: true }))).status).toBe(200);
    expect((await attemptsOf(paymentid))[0].result).toBe('REFUSED');
    expect((await sub(owner)).status).toBe('past_due');
  });

  it('CT04: resposta perdida (timeout) resolvida pelo PAYMENT_CONFIRMED', async () => {
    process.env.ASAAS_CHARGE_TIMEOUT_MS = '300';
    const owner = await registerOwner('wh-ct04');
    sim.failNext('POST', /^\/v3\/payments$/, 'hang', true);
    expect((await doCheckout(owner)).status).toBe(202);
    const [inv] = await invoices(owner);
    expect((await attemptsOf(inv.paymentid))[0].result).toBe('TIMEOUT');

    expect((await send(evt('PAYMENT_CONFIRMED', lastPayment()))).status).toBe(200);
    expect((await invoices(owner))[0].status).toBe('PAID');
    expect((await attemptsOf(inv.paymentid))[0]).toMatchObject({ result: 'APPROVED', resolved_by: 'WEBHOOK' });
    expect((await sub(owner)).status).toBe('active');
  });

  it('remessa marcada como não processada, mas o Asaas cobrou -> aprovação tardia pelo webhook', async () => {
    process.env.ASAAS_CHARGE_TIMEOUT_MS = '300';
    const { owner, paymentid } = await renewalInAnalysis('wh-late');
    // a renovação em análise foi reprovada; uma 2ª remessa dá timeout e a reconciliação não acha a cobrança
    await send(evt('PAYMENT_REPROVED_BY_RISK_ANALYSIS', lastPayment()));
    sim.failNext('POST', /^\/v3\/payments$/, 'hang', true);
    expect((await engine.charge(paymentid, 'SCHEDULED')).result).toBe('TIMEOUT');
    const charged = lastPayment();
    const ref = charged.externalReference;
    charged.externalReference = null; // o Asaas ainda não indexou a referência
    const [, second] = await attemptsOf(paymentid);
    expect(await engine.reconcile(second.attemptid)).toBe('ERROR');
    charged.externalReference = ref;

    expect((await send(evt('PAYMENT_CONFIRMED', charged))).status).toBe(200);
    expect((await attemptsOf(paymentid))[1]).toMatchObject({ result: 'APPROVED', resolved_by: 'WEBHOOK', asaas_payment_id: charged.id });
    expect((await invoices(owner)).find((i) => i.paymentid === paymentid).status).toBe('PAID');
    expect((await sub(owner)).status).toBe('active');
  });

  it('recusa chegando para uma remessa já recusada na hora não reescreve a remessa', async () => {
    const { owner } = await paidOwner('wh-late-refused');
    const s = await sub(owner);
    const paymentid = randomUUID().slice(0, 30);
    await db.query(
      `INSERT INTO subscription_payment (paymentid, subscriptionid, origin, planid, cycle, value, status, due_date, period_start, period_end)
       VALUES (?, ?, 'RENEWAL', 'plan_pro', 'MONTHLY', 89.90, 'ISSUED', '2030-01-01', '2030-01-01 00:00:00', '2030-01-31 23:59:59')`,
      [paymentid, s.subscriptionid]
    );
    sim.chargeQueue.push('REFUSED');
    await engine.charge(paymentid, 'SCHEDULED');
    const [before] = await attemptsOf(paymentid);
    expect(before).toMatchObject({ result: 'REFUSED', resolved_by: 'SYNC' });
    await send(evt('PAYMENT_CREDIT_CARD_CAPTURE_REFUSED', { id: 'pay_recusada', externalReference: before.attemptid, status: 'PENDING' }));
    expect((await attemptsOf(paymentid))[0]).toEqual(before);
  });

  it('CT05: dinheiro caiu (RECEIVED) -> só asaas_status e líquido', async () => {
    const { owner, inv, payment } = await paidOwner('wh-ct05');
    const before = await sub(owner);
    expect((await send(evt('PAYMENT_RECEIVED', { ...payment, status: 'RECEIVED', netValue: 87.1 }))).status).toBe(200);
    const [after] = await invoices(owner);
    expect(after).toMatchObject({ status: 'PAID', asaas_status: 'RECEIVED', net_value: '87.10', paid_at: inv.paid_at });
    expect(await sub(owner)).toEqual(before);
  });

  it('CT06: o mesmo evento duas vezes é processado uma vez', async () => {
    const owner = await registerOwner('wh-ct06');
    sim.chargeQueue.push('RISK');
    await doCheckout(owner);
    const payment = lastPayment();
    payment.status = 'CONFIRMED';
    const body = evt('PAYMENT_CONFIRMED', payment);
    expect((await send(body)).status).toBe(200);
    const firstSub = await sub(owner);
    const spy = jest.spyOn(webhookService, 'process');
    const res = await send(body);
    expect(res.status).toBe(200);
    expect(await eventRow(body.id)).toHaveLength(1);
    expect(await sub(owner)).toEqual(firstSub);
    expect(spy).not.toHaveBeenCalled(); // duplicado já processado: nem chega a processar
  });

  it('CT11: recusa antiga chegando depois da aprovação não muda nada', async () => {
    const { owner, payment } = await paidOwner('wh-ct11');
    const before = { s: await sub(owner), i: await invoices(owner) };
    expect((await send(evt('PAYMENT_CREDIT_CARD_CAPTURE_REFUSED', payment))).status).toBe(200);
    expect(await sub(owner)).toEqual(before.s);
    expect(await invoices(owner)).toEqual(before.i);
  });

  it('CT12: cobrança desconhecida -> 200, gravado e ignorado', async () => {
    const body = evt('PAYMENT_CONFIRMED', { id: 'pay_painel', externalReference: 'nao-existe', status: 'CONFIRMED' });
    expect((await send(body)).status).toBe(200);
    const [row] = await eventRow(body.id);
    expect(row).toMatchObject({ event: 'PAYMENT_CONFIRMED', error: null });
    expect(row.processed_at).toBeTruthy();
  });

  it('eventos fora do mapa (PAYMENT_CREATED, PAYMENT_CHECKOUT_VIEWED) são gravados e ignorados', async () => {
    const { owner, payment } = await paidOwner('wh-other');
    const before = await invoices(owner);
    for (const name of ['PAYMENT_CREATED', 'PAYMENT_CHECKOUT_VIEWED', 'PAYMENT_UPDATED']) {
      const body = evt(name, payment);
      expect((await send(body)).status).toBe(200);
      expect((await eventRow(body.id))[0].processed_at).toBeTruthy();
    }
    expect(await invoices(owner)).toEqual(before);
  });

  /* -------------------------------- Estornos -------------------------------- */

  it('CT07: estorno integral -> fatura CANCELED (REFUND), refunded_value = pago, suspended', async () => {
    const { owner, payment } = await paidOwner('wh-ct07');
    await gateway.refundPayment(payment.id);
    expect((await send(evt('PAYMENT_REFUNDED', { ...payment, refunds: null }))).status).toBe(200); // total vem da consulta
    const [inv] = await invoices(owner);
    expect(inv).toMatchObject({ status: 'CANCELED', cancel_reason: 'REFUND', refunded_value: '89.90', asaas_status: 'REFUNDED' });
    expect((await sub(owner)).status).toBe('suspended');
  });

  it('CT08: estorno parcial -> refunded_value 30.00; fatura continua PAID; assinatura sem mudança', async () => {
    const { owner, payment } = await paidOwner('wh-ct08');
    await gateway.refundPayment(payment.id, 30);
    expect((await send(evt('PAYMENT_PARTIALLY_REFUNDED', payment))).status).toBe(200);
    expect((await invoices(owner))[0]).toMatchObject({ status: 'PAID', refunded_value: '30.00' });
    expect((await sub(owner)).status).toBe('active');

    // segundo estorno parcial: soma
    await gateway.refundPayment(payment.id, 20);
    await send(evt('PAYMENT_PARTIALLY_REFUNDED', payment));
    expect((await invoices(owner))[0].refunded_value).toBe('50.00');
  });

  it('estorno de uma fatura antiga não suspende quem está com o período atual pago (decisão)', async () => {
    const { owner, inv, payment } = await paidOwner('wh-old');
    const s = await sub(owner);
    const start = addDaysToDate(inv.period_end.slice(0, 10), 1);
    const end = `${addDaysToDate(start, 30)} 23:59:59`;
    await db.query(
      `INSERT INTO subscription_payment (paymentid, subscriptionid, origin, planid, cycle, value, status, due_date, period_start, period_end, paid_at, paid_value)
       VALUES (?, ?, 'RENEWAL', 'plan_pro', 'MONTHLY', 89.90, 'PAID', ?, ?, ?, NOW(), 89.90)`,
      [randomUUID().slice(0, 30), s.subscriptionid, start, `${start} 00:00:00`, end]
    );
    await updateSubscription(owner.barbershopid, `current_period_end = '${end}'`);

    await gateway.refundPayment(payment.id);
    expect((await send(evt('PAYMENT_REFUNDED', payment))).status).toBe(200);
    expect((await invoices(owner)).find((i) => i.paymentid === inv.paymentid)).toMatchObject({ status: 'CANCELED', cancel_reason: 'REFUND' });
    expect((await sub(owner)).status).toBe('active');
  });

  it('estorno integral sem a lista de estornos na cobrança -> refunded_value = valor pago', async () => {
    const { owner, payment } = await paidOwner('wh-full-norefunds');
    payment.status = 'REFUNDED';
    payment.refunds = null;
    expect((await send(evt('PAYMENT_REFUNDED', payment))).status).toBe(200);
    expect((await invoices(owner))[0]).toMatchObject({ status: 'CANCELED', refunded_value: '89.90' });
  });

  it('só estornos concluídos (DONE) entram no total', async () => {
    const { owner, payment } = await paidOwner('wh-done');
    payment.refunds = [{ status: 'PENDING', value: 30 }, { status: 'DONE', value: 10 }, { status: 'CANCELLED', value: 5 }];
    expect((await send(evt('PAYMENT_PARTIALLY_REFUNDED', payment))).status).toBe(200);
    expect((await invoices(owner))[0]).toMatchObject({ status: 'PAID', refunded_value: '10.00' });
  });

  it('estorno de uma fatura que nunca foi paga é ignorado', async () => {
    const { owner, paymentid, payment } = await renewalInAnalysis('wh-refund-unpaid');
    payment.status = 'REFUNDED';
    payment.refunds = [{ status: 'DONE', value: 89.9 }];
    expect((await send(evt('PAYMENT_REFUNDED', payment))).status).toBe(200);
    expect((await invoices(owner)).find((i) => i.paymentid === paymentid)).toMatchObject({ status: 'ISSUED', refunded_value: '0.00' });
  });

  it('CT10: estorno do arrependimento (assinatura já canceled) só registra os valores', async () => {
    const { owner, payment } = await paidOwner('wh-ct10');
    await updateSubscription(owner.barbershopid, `status = 'canceled', canceled_at = NOW()`);
    await gateway.refundPayment(payment.id);
    expect((await send(evt('PAYMENT_REFUNDED', payment))).status).toBe(200);
    expect((await invoices(owner))[0]).toMatchObject({ status: 'CANCELED', refunded_value: '89.90' });
    expect((await sub(owner)).status).toBe('canceled');
  });

  /* -------------------------------- Chargeback -------------------------------- */

  it('CT09: chargeback -> CANCELED (CHARGEBACK) e suspended; disputa só registra; ganho reativa (decisão)', async () => {
    const { owner, payment } = await paidOwner('wh-ct09');
    expect((await send(evt('PAYMENT_CHARGEBACK_REQUESTED', { ...payment, status: 'CHARGEBACK_REQUESTED' }))).status).toBe(200);
    expect((await invoices(owner))[0]).toMatchObject({ status: 'CANCELED', cancel_reason: 'CHARGEBACK', asaas_status: 'CHARGEBACK_REQUESTED' });
    expect((await sub(owner)).status).toBe('suspended');

    await send(evt('PAYMENT_CHARGEBACK_DISPUTE', { ...payment, status: 'CHARGEBACK_DISPUTE' }));
    await send(evt('PAYMENT_AWAITING_CHARGEBACK_REVERSAL', { ...payment, status: 'AWAITING_CHARGEBACK_REVERSAL' }));
    expect((await invoices(owner))[0]).toMatchObject({ status: 'CANCELED', asaas_status: 'AWAITING_CHARGEBACK_REVERSAL' });
    expect((await sub(owner)).status).toBe('suspended');

    // O Asaas ganhou a disputa: a cobrança volta a confirmada.
    expect((await send(evt('PAYMENT_CONFIRMED', { ...payment, status: 'CONFIRMED' }))).status).toBe(200);
    expect((await invoices(owner))[0]).toMatchObject({ status: 'PAID', cancel_reason: null, canceled_at: null });
    expect(await sub(owner)).toMatchObject({ status: 'active', suspended_at: null });
  });

  it('chargeback perdido (vira REFUNDED) -> registra o estorno; fatura continua CANCELED (CHARGEBACK); suspended', async () => {
    const { owner, payment } = await paidOwner('wh-cb-lost');
    await send(evt('PAYMENT_CHARGEBACK_REQUESTED', { ...payment, status: 'CHARGEBACK_REQUESTED' }));
    await gateway.refundPayment(payment.id);
    expect((await send(evt('PAYMENT_REFUNDED', payment))).status).toBe(200);
    expect((await invoices(owner))[0]).toMatchObject({ status: 'CANCELED', cancel_reason: 'CHARGEBACK', refunded_value: '89.90' });
    expect((await sub(owner)).status).toBe('suspended');
  });

  it('chargeback ganho depois que o período acabou -> fatura volta a PAID, mas não reativa', async () => {
    const { owner, payment } = await paidOwner('wh-cb-late');
    await send(evt('PAYMENT_CHARGEBACK_REQUESTED', { ...payment, status: 'CHARGEBACK_REQUESTED' }));
    const past = `${addDaysToDate(billingDate(), -1)} 23:59:59`;
    await db.query(`UPDATE subscription_payment p JOIN subscription s ON s.subscriptionid = p.subscriptionid SET p.period_end = ? WHERE s.barbershopid = ?`, [past, owner.barbershopid]);
    await updateSubscription(owner.barbershopid, `current_period_end = '${past}'`);
    await send(evt('PAYMENT_CONFIRMED', { ...payment, status: 'CONFIRMED' }));
    expect((await invoices(owner))[0].status).toBe('PAID');
    expect((await sub(owner)).status).toBe('suspended');
  });

  /* --------------------------------- Falhas --------------------------------- */

  it('CT13: erro no processamento -> 200, erro gravado; reprocessar depois resolve', async () => {
    const { owner, payment } = await paidOwner('wh-ct13');
    await gateway.refundPayment(payment.id);
    sim.failNext('GET', new RegExp(`/v3/payments/${payment.id}$`), { status: 500, body: { errors: [{ code: 'x', description: 'erro' }] } });
    const body = evt('PAYMENT_REFUNDED', payment);
    expect((await send(body)).status).toBe(200);
    const [row] = await eventRow(body.id);
    expect(row.processed_at).toBeNull();
    expect(row.error).toBeTruthy();
    expect((await invoices(owner))[0].status).toBe('PAID');

    const again = await webhookService.process(row.eventid); // o agendador (card 10) faz isso
    expect(again.status).toBe('PROCESSED');
    expect((await invoices(owner))[0].status).toBe('CANCELED');
    expect((await eventRow(body.id))[0]).toMatchObject({ error: null });
  });

  it('evento que falhou e é reenviado pelo Asaas é processado na reentrega', async () => {
    const { owner, payment } = await paidOwner('wh-redeliver');
    await gateway.refundPayment(payment.id);
    sim.failNext('GET', new RegExp(`/v3/payments/${payment.id}$`), { status: 500, body: {} });
    const body = evt('PAYMENT_REFUNDED', payment);
    await send(body);
    expect((await send(body)).status).toBe(200);
    expect(await eventRow(body.id)).toHaveLength(1);
    expect((await invoices(owner))[0].status).toBe('CANCELED');
  });

  it('cobrança da mesma fatura em andamento (lock ocupado) -> 200 com erro LOCKED para reprocessar', async () => {
    const { owner, inv, payment } = await paidOwner('wh-lock');
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const holding = db.withLock(`charge:${inv.paymentid}`, 0, () => held);
    await new Promise((r) => setTimeout(r, 50));
    const body = evt('PAYMENT_CHARGEBACK_REQUESTED', { ...payment, status: 'CHARGEBACK_REQUESTED' });
    const started = Date.now();
    expect((await send(body)).status).toBe(200);
    expect(Date.now() - started).toBeLessThan(9000); // RF08
    release();
    await holding;
    expect((await eventRow(body.id))[0].error).toMatch(/^LOCKED/);
    expect((await sub(owner)).status).toBe('active');
  }, 20000);

  it('banco indisponível ao gravar -> 500 para o Asaas reenviar', async () => {
    jest.spyOn(db, 'query').mockRejectedValueOnce(new Error('ECONNREFUSED'));
    expect((await send(evt('PAYMENT_CONFIRMED', { id: 'pay_x' }))).status).toBe(500);
  });

  it('RF07: loga evento, id e resultado, nunca o payload', async () => {
    const info = jest.spyOn(console, 'info').mockImplementation(() => undefined);
    const { payment } = await paidOwner('wh-log');
    const body = evt('PAYMENT_RECEIVED', { ...payment, status: 'RECEIVED' });
    await send(body);
    const logged = JSON.stringify(info.mock.calls);
    expect(logged).toContain(`PAYMENT_RECEIVED ${body.id} -> STATUS_UPDATED`);
    expect(logged).not.toMatch(new RegExp(`${payment.customer}|tok_|creditCard`));
  });
});
