import { randomUUID } from 'crypto';
import db from '../../src/dbConfig/db';
import { AsaasGateway } from '../../src/Integration/Asaas';
import { runBillingJob } from '../../src/Jobs/BillingJob';
import { addDaysToDate, billingDate, computeBillingPeriod, nowBillingDateTime } from '../../src/Utils/BillingDates';
import { api, auth, closeDb, Owner, PASSWORD, registerOwner, uniqueEmail, uniquePhone, updateSubscription } from '../helpers/api';
import { APPROVED_CARD, AsaasSimulator } from '../helpers/asaasSimulator';
import { FakeAsaas } from '../helpers/fakeAsaas';

/** Card 12: cancelamento, arrependimento e reativação. */
describe('cancelamento da assinatura', () => {
  const fake = new FakeAsaas();
  const sim = new AsaasSimulator(fake);
  const CPF = '52998224725';
  const TOKEN = 'token-de-teste-do-webhook-com-mais-de-32-caracteres';
  const today = () => billingDate();
  const REFUND_PATH = /^\/v3\/payments\/[^/]+\/refund$/;

  const cardBody = {
    cpfCnpj: CPF,
    card: { holderName: 'JOAO DA SILVA', number: APPROVED_CARD, expiryMonth: '12', expiryYear: '2030', ccv: '123' },
    holder: { name: 'João da Silva', email: 'joao@email.com', cpfCnpj: CPF, postalCode: '01310100', addressNumber: '150', phone: '11987654321' },
  };
  const doCheckout = (owner: Owner, cycle = 'MONTHLY') =>
    api().post('/subscription/checkout').set(auth(owner.token)).send({ planid: 'plan_pro', cycle, ...cardBody });
  const preview = (owner: Owner) => api().get('/subscription/cancel-preview').set(auth(owner.token));
  const cancel = (owner: Owner, body: Record<string, unknown> = { reason: 'PRICE' }) =>
    api().post('/subscription/cancel').set(auth(owner.token)).send(body);
  const reactivate = (owner: Owner) => api().post('/subscription/reactivate').set(auth(owner.token)).send({});
  const createCategory = (owner: Owner) => api().post('/category').set(auth(owner.token)).send({ categorydescription: `Cat ${randomUUID().slice(0, 6)}`, categoryvalue: 10 });

  const sub = async (owner: Owner) => ((await db.query(`SELECT * FROM subscription WHERE barbershopid = ?`, [owner.barbershopid])) as any)[0];
  const invoices = async (owner: Owner) => (await db.query(
    `SELECT p.* FROM subscription_payment p JOIN subscription s ON s.subscriptionid = p.subscriptionid
      WHERE s.barbershopid = ? ORDER BY p.created_at, p.paymentid`, [owner.barbershopid])) as any[];
  const refundCalls = () => sim.requestsTo('POST', REFUND_PATH).length;

  /** Move o 1º pagamento (e a fatura dele) para `days` dias atrás. */
  async function paidDaysAgo(owner: Owner, days: number) {
    const s = await sub(owner);
    const when = `${addDaysToDate(today(), -days)} ${nowBillingDateTime().slice(11, 19)}`;
    await db.query(`UPDATE subscription_payment SET paid_at = ? WHERE subscriptionid = ? AND paid_at = ?`, [when, s.subscriptionid, s.first_paid_at]);
    await updateSubscription(owner.barbershopid, `first_paid_at = '${when}'`);
  }

  /** O período pago (fatura do checkout) passa a ser o mês que terminou ontem: a renovação cobre o de hoje. */
  async function periodEndedYesterday(owner: Owner) {
    const s = await sub(owner);
    await db.query(`UPDATE subscription_payment SET period_start = ?, period_end = ? WHERE subscriptionid = ?`,
      [`${addDaysToDate(today(), -31)} 00:00:00`, `${addDaysToDate(today(), -1)} 23:59:59`, s.subscriptionid]);
    await updateSubscription(owner.barbershopid, `current_period_end = '${addDaysToDate(today(), -1)} 23:59:59'`);
  }

  /** Assinou durante o trial (o trial ainda vale). */
  async function subscribedInTrial(tag: string) {
    const owner = await registerOwner(tag);
    const res = await doCheckout(owner);
    expect(res.status).toBe(200);
    return owner;
  }

  /** Assinou depois de o trial vencer. */
  async function subscribedAfterTrial(tag: string, cycle = 'MONTHLY') {
    const owner = await registerOwner(tag);
    await updateSubscription(owner.barbershopid, `trial_ends_at = '${addDaysToDate(today(), -1)} 23:59:59', status = 'expired'`);
    const res = await doCheckout(owner, cycle);
    expect(res.status).toBe(200);
    return owner;
  }

  /** Assinatura em atraso: período acabou ontem, renovação de hoje em aberto. */
  async function pastDue(tag: string, invoiceStatus = 'FAILED') {
    const owner = await subscribedAfterTrial(tag);
    await paidDaysAgo(owner, 40);
    const s = await sub(owner);
    await periodEndedYesterday(owner);
    const period = computeBillingPeriod(today(), 'MONTHLY');
    const paymentid = randomUUID().slice(0, 30);
    await db.query(
      `INSERT INTO subscription_payment (paymentid, subscriptionid, origin, planid, cycle, value, status, due_date, period_start, period_end, next_attempt_at)
       VALUES (?, ?, 'RENEWAL', 'plan_pro', 'MONTHLY', 89.90, ?, ?, ?, ?, ?)`,
      [paymentid, s.subscriptionid, invoiceStatus, today(), period.periodStart, period.periodEnd, `${addDaysToDate(today(), 1)} 00:00:00`]
    );
    await updateSubscription(owner.barbershopid,
      `status = 'past_due', past_due_since = NOW(), current_period_end = '${addDaysToDate(today(), -1)} 23:59:59'`);
    return { owner, paymentid };
  }

  beforeAll(async () => {
    process.env.ASAAS_API_URL = await fake.start();
  });
  beforeEach(() => {
    sim.reset();
    process.env.ASAAS_API_KEY = 'chave_de_teste';
    process.env.ASAAS_WEBHOOK_TOKEN = TOKEN;
    for (const m of ['warn', 'info', 'log'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await fake.stop();
    await closeDb();
  });

  describe('arrependimento', () => {
    it('CT01/CT02: assinou fora do trial -> prévia REFUND; cancela, estorna e encerra; escritas bloqueadas', async () => {
      const owner = await subscribedAfterTrial('cn-ct01');
      await paidDaysAgo(owner, 3);

      const pv = await preview(owner);
      expect(pv.status).toBe(200);
      expect(pv.body.data).toEqual({ type: 'REFUND', refund_value: 89.9, access_until: null, back_to_trial: false });

      const res = await cancel(owner, { reason: 'PRICE' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ message: 'Assinatura cancelada e pagamento estornado.', data: { type: 'REFUND', status: 'canceled', refunded_value: 89.9 } });
      expect(refundCalls()).toBe(1);

      const [inv] = await invoices(owner);
      expect(inv).toMatchObject({ status: 'CANCELED', cancel_reason: 'REFUND', refunded_value: '89.90', asaas_status: 'REFUNDED' });
      const s = await sub(owner);
      expect(s).toMatchObject({ status: 'canceled', cancel_reason: 'PRICE', cancel_reason_detail: null, cancel_at_period_end: 0 });
      expect(s.canceled_at).not.toBeNull();
      expect(s.first_paid_at).not.toBeNull();
      expect((await createCategory(owner)).status).toBe(402);
    });

    it('assinou durante o trial -> volta para o trial até a data original', async () => {
      const owner = await subscribedInTrial('cn-trial');
      const before = await sub(owner);
      expect(before.status).toBe('active');

      const pv = await preview(owner);
      expect(pv.body.data).toEqual({ type: 'REFUND', refund_value: 89.9, access_until: before.trial_ends_at, back_to_trial: true });

      const res = await cancel(owner, { reason: 'OTHER', reason_detail: '  Achei caro  ' });
      expect(res.status).toBe(200);
      expect(res.body.message).toContain('Seu período de teste continua até');
      expect(res.body.data).toMatchObject({ type: 'REFUND', status: 'trialing', trial_ends_at: before.trial_ends_at, current_period_end: null });

      const s = await sub(owner);
      expect(s).toMatchObject({
        status: 'trialing', trial_ends_at: before.trial_ends_at, price: null, current_period_end: null, sale_date: null,
        billing_anchor_day: null, pending_planid: null, cancel_reason: 'OTHER', cancel_reason_detail: 'Achei caro', first_paid_at: before.first_paid_at,
      });
      expect((await createCategory(owner)).status).toBe(201);
      expect((await api().get('/subscription').set(auth(owner.token))).body.data).toMatchObject({ status: 'trialing' });
    });

    it('CT03: 1º pagamento há 8 dias -> END_OF_PERIOD, sem estorno', async () => {
      const owner = await subscribedAfterTrial('cn-ct03');
      await paidDaysAgo(owner, 8);
      expect((await preview(owner)).body.data.type).toBe('END_OF_PERIOD');
      const res = await cancel(owner);
      expect(res.body.data).toMatchObject({ type: 'END_OF_PERIOD', status: 'active', cancel_at_period_end: true });
      expect(refundCalls()).toBe(0);
    });

    it('CT04: vale uma vez -> quem se arrependeu e assinou de novo cancela no fim do período', async () => {
      const owner = await subscribedAfterTrial('cn-ct04');
      expect((await cancel(owner)).body.data.type).toBe('REFUND');
      const firstPaid = (await sub(owner)).first_paid_at;

      expect((await doCheckout(owner)).status).toBe(200);
      expect((await sub(owner)).first_paid_at).toBe(firstPaid); // a reassinatura não reabre a janela
      expect((await preview(owner)).body.data.type).toBe('END_OF_PERIOD');
      expect((await cancel(owner)).body.data.type).toBe('END_OF_PERIOD');
      expect(refundCalls()).toBe(1);
    });

    it('vale uma vez também para quem voltou ao trial e assinou de novo', async () => {
      const owner = await subscribedInTrial('cn-twice');
      expect((await cancel(owner)).body.data.status).toBe('trialing');
      expect((await doCheckout(owner)).status).toBe(200);
      expect((await cancel(owner)).body.data.type).toBe('END_OF_PERIOD');
      expect(refundCalls()).toBe(1);
    });

    it('CT05: estorno falha no Asaas -> 502 e nada muda', async () => {
      const owner = await subscribedAfterTrial('cn-ct05');
      const before = await sub(owner);
      sim.failNext('POST', REFUND_PATH, { status: 500, body: { errors: [{ code: 'internal_error', description: 'Erro interno' }] } });

      const res = await cancel(owner);
      expect(res.status).toBe(502);
      expect(res.body).toMatchObject({ success: false, error: 'REFUND_FAILED' });
      expect(res.body.message).toContain('suporte');
      expect(await sub(owner)).toEqual(before);
      expect((await invoices(owner))[0]).toMatchObject({ status: 'PAID', refunded_value: '0.00', cancel_reason: null });
    });

    it('estorno já feito no Asaas (nova tentativa) -> não estorna de novo, só registra', async () => {
      const owner = await subscribedAfterTrial('cn-idem');
      const [inv] = await invoices(owner);
      await new AsaasGateway().refundPayment(inv.asaas_payment_id);
      expect(refundCalls()).toBe(1);

      const res = await cancel(owner);
      expect(res.status).toBe(200);
      expect(refundCalls()).toBe(1);
      expect((await invoices(owner))[0]).toMatchObject({ status: 'CANCELED', cancel_reason: 'REFUND', refunded_value: '89.90' });
    });

    it('RF07: webhook do estorno depois do arrependimento não tem efeito duplicado', async () => {
      for (const inTrial of [false, true]) {
        const owner = inTrial ? await subscribedInTrial('cn-wh-t') : await subscribedAfterTrial('cn-wh');
        expect((await cancel(owner)).status).toBe(200);
        const subBefore = await sub(owner);
        const [invBefore] = await invoices(owner);
        const payment = sim.payments.get(invBefore.asaas_payment_id)!;
        const event = { id: `evt_${randomUUID()}`, event: 'PAYMENT_REFUNDED', dateCreated: `${today()} 10:00:00`, payment: { object: 'payment', ...JSON.parse(JSON.stringify(payment)) } };

        const res = await api().post('/webhooks/asaas').set('asaas-access-token', TOKEN).send(event);
        expect(res.status).toBe(200);
        expect(await sub(owner)).toEqual(subBefore);
        const [invAfter] = await invoices(owner);
        expect(invAfter).toMatchObject({ status: 'CANCELED', cancel_reason: 'REFUND', refunded_value: '89.90' });
      }
    });
  });

  describe('cancelamento normal', () => {
    it('CT06/CT07/CT08: agenda sem chamar o Asaas, mantém o acesso e o job não renova', async () => {
      const owner = await subscribedAfterTrial('cn-ct06');
      await paidDaysAgo(owner, 40);
      const callsBefore = fake.requests.length;

      const res = await cancel(owner, { reason: 'NOT_USING' });
      expect(res.status).toBe(200);
      const s = await sub(owner);
      expect(res.body.message).toBe(`Assinatura cancelada. Acesso mantido até ${s.current_period_end.slice(8, 10)}/${s.current_period_end.slice(5, 7)}/${s.current_period_end.slice(0, 4)}.`);
      expect(s).toMatchObject({ status: 'active', cancel_at_period_end: 1, cancel_reason: 'NOT_USING' });
      expect(fake.requests.length).toBe(callsBefore);
      expect((await createCategory(owner)).status).toBe(201);

      await periodEndedYesterday(owner);
      await runBillingJob({ now: new Date() });
      expect(await invoices(owner)).toHaveLength(1);
      expect(await sub(owner)).toMatchObject({ status: 'canceled', cancel_reason: 'NOT_USING' });
    });

    it('CT09: em past_due cancela na hora e a fatura em aberto para de ser cobrada', async () => {
      const { owner, paymentid } = await pastDue('cn-ct09');
      expect((await preview(owner)).body.data).toEqual({ type: 'IMMEDIATE', refund_value: null, access_until: null, back_to_trial: false });

      const res = await cancel(owner, { reason: 'CLOSED' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ message: 'Assinatura cancelada.', data: { type: 'IMMEDIATE', status: 'canceled' } });
      const inv = (await invoices(owner)).find((i) => i.paymentid === paymentid);
      expect(inv).toMatchObject({ status: 'CANCELED', cancel_reason: 'SUBSCRIPTION_CANCELED', next_attempt_at: null });
      expect(await sub(owner)).toMatchObject({ status: 'canceled', cancel_reason: 'CLOSED' });
      expect(refundCalls()).toBe(0);
    });

    it('cobrança da renovação sem resposta: confirma antes de decidir (pendente -> 409; aprovada -> fim do período)', async () => {
      const { owner, paymentid } = await pastDue('cn-pend', 'ISSUED');
      sim.chargeQueue.push('RISK');
      const put = await api().put('/billing/payment-method').set(auth(owner.token)).send(cardBody);
      expect(put.body.data.charge).toMatchObject({ result: 'PENDING_ANALYSIS' });

      const blocked = await cancel(owner);
      expect(blocked.status).toBe(409);
      expect(blocked.body.error).toBe('PAYMENT_PROCESSING');
      expect((await sub(owner)).status).toBe('past_due');

      const last = sim.cardPayments()[sim.cardPayments().length - 1];
      last.status = 'CONFIRMED';
      const res = await cancel(owner);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ type: 'END_OF_PERIOD', status: 'active', cancel_at_period_end: true });
      expect((await invoices(owner)).find((i) => i.paymentid === paymentid)).toMatchObject({ status: 'PAID' });
    });

    it('CT10: anual pago há 4 meses -> END_OF_PERIOD, sem estorno', async () => {
      const owner = await subscribedAfterTrial('cn-ct10', 'YEARLY');
      await paidDaysAgo(owner, 120);
      const res = await cancel(owner);
      expect(res.body.data).toMatchObject({ type: 'END_OF_PERIOD', cancel_at_period_end: true });
      expect(refundCalls()).toBe(0);
    });
  });

  describe('validação e permissões', () => {
    it.each([
      ['sem motivo', {}],
      ['motivo fora da lista', { reason: 'XPTO' }],
      ['OTHER sem detalhe', { reason: 'OTHER' }],
      ['OTHER com detalhe em branco', { reason: 'OTHER', reason_detail: '   ' }],
      ['detalhe acima de 500', { reason: 'PRICE', reason_detail: 'x'.repeat(501) }],
    ])('CT11: %s -> 400', async (_, body) => {
      const owner = await subscribedAfterTrial('cn-ct11');
      const res = await cancel(owner, body);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('INVALID_REASON');
      expect(await sub(owner)).toMatchObject({ status: 'active', cancel_at_period_end: 0, cancel_reason: null });
    });

    it('detalhe com exatamente 500 caracteres é aceito', async () => {
      const owner = await subscribedAfterTrial('cn-500');
      await paidDaysAgo(owner, 30);
      expect((await cancel(owner, { reason: 'PRICE', reason_detail: 'x'.repeat(500) })).status).toBe(200);
    });

    it('CT12: cancelar duas vezes -> 409', async () => {
      const owner = await subscribedAfterTrial('cn-ct12');
      await paidDaysAgo(owner, 30);
      expect((await cancel(owner)).status).toBe(200);
      const again = await cancel(owner);
      expect(again.status).toBe(409);
      expect(again.body.error).toBe('ALREADY_CANCELED');
      expect((await preview(owner)).status).toBe(409);
    });

    it.each([['trialing'], ['comped'], ['canceled'], ['expired']])('RF01: em %s -> 409', async (status) => {
      const owner = await registerOwner('cn-rf01');
      if (status !== 'trialing') await updateSubscription(owner.barbershopid, `status = '${status}'`);
      const res = await cancel(owner);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: 'NOTHING_TO_CANCEL', message: 'Não há assinatura paga para cancelar.' });
      expect((await preview(owner)).status).toBe(409);
    });

    it('suspensa por falta de pagamento: cancela na hora e a fatura em aberto deixa de ser cobrada', async () => {
      const { owner, paymentid } = await pastDue('cn-susp');
      await updateSubscription(owner.barbershopid, `status = 'suspended', suspended_at = NOW()`);
      expect((await preview(owner)).body.data).toEqual({ type: 'IMMEDIATE', refund_value: null, access_until: null, back_to_trial: false });

      const res = await cancel(owner);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ type: 'IMMEDIATE', status: 'canceled', refunded_value: null });
      expect(await sub(owner)).toMatchObject({ status: 'canceled', cancel_reason: 'PRICE' });
      const invoice = (await invoices(owner)).find((i) => i.paymentid === paymentid);
      expect(invoice).toMatchObject({ status: 'CANCELED', cancel_reason: 'SUBSCRIPTION_CANCELED', next_attempt_at: null });
      expect(refundCalls()).toBe(0);
      expect((await createCategory(owner)).status).toBe(402);

      // Voltar é pelo checkout, sem cobrar a fatura antiga.
      expect((await doCheckout(owner)).status).toBe(200);
      expect((await sub(owner)).status).toBe('active');
      expect((await invoices(owner)).find((i) => i.paymentid === paymentid).status).toBe('CANCELED');
    });

    it.each([[0], [1]])('suspensa com o período ainda vigente (chargeback; cancelamento agendado = %s): cancela na hora', async (scheduled) => {
      const owner = await subscribedAfterTrial(`cn-susp-vig${scheduled}`);
      await paidDaysAgo(owner, 20);
      await updateSubscription(owner.barbershopid, `status = 'suspended', suspended_at = NOW(), cancel_at_period_end = ${scheduled}`);
      expect((await preview(owner)).body.data.type).toBe('IMMEDIATE');
      expect((await cancel(owner)).body.data).toMatchObject({ type: 'IMMEDIATE', status: 'canceled', cancel_at_period_end: false });
    });

    it('CT15: barber recebe 403 nas três rotas', async () => {
      const owner = await subscribedAfterTrial('cn-ct15');
      const email = uniqueEmail('cn-barber');
      await api().post('/barber').set(auth(owner.token)).send({ username: 'Barbeiro', email, password: PASSWORD, phone: uniquePhone() });
      const token = (await api().post('/login').send({ email, password: PASSWORD })).body.data.token;
      expect((await api().get('/subscription/cancel-preview').set(auth(token))).status).toBe(403);
      expect((await api().post('/subscription/cancel').set(auth(token)).send({ reason: 'PRICE' })).status).toBe(403);
      expect((await api().post('/subscription/reactivate').set(auth(token))).status).toBe(403);
      expect((await sub(owner)).status).toBe('active');
    });

    it('RF10: com outra operação de pagamento em andamento -> 409', async () => {
      const owner = await subscribedAfterTrial('cn-lock');
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      let signal!: () => void;
      const acquired = new Promise<void>((r) => (signal = r));
      const holder = db.withLock(`checkout:${owner.barbershopid}`, 0, async () => { signal(); await held; });
      await acquired;
      const res = await cancel(owner);
      release();
      await holder;
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('CHECKOUT_IN_PROGRESS');
      expect((await sub(owner)).status).toBe('active');
    });
  });

  describe('reativação', () => {
    it('CT13: reativa com o mesmo preço e o job volta a gerar a renovação', async () => {
      const owner = await subscribedAfterTrial('cn-ct13');
      await paidDaysAgo(owner, 30);
      await updateSubscription(owner.barbershopid, `price = 79.90`); // preço congelado diferente do atual
      expect((await cancel(owner)).status).toBe(200);

      const res = await reactivate(owner);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ status: 'active', cancel_at_period_end: false });
      expect(await sub(owner)).toMatchObject({ cancel_at_period_end: 0, cancel_reason: null, cancel_reason_detail: null, price: '79.90' });

      await periodEndedYesterday(owner);
      await runBillingJob({ now: new Date() });
      const renewal = (await invoices(owner)).find((i) => i.origin === 'RENEWAL');
      expect(renewal).toMatchObject({ value: '79.90', status: 'PAID' });
    });

    it('CT14: depois de encerrada -> 409 orientando o checkout', async () => {
      const { owner } = await pastDue('cn-ct14');
      expect((await cancel(owner)).status).toBe(200);
      const res = await reactivate(owner);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('USE_CHECKOUT');
    });

    it('sem cancelamento agendado -> 409', async () => {
      const owner = await subscribedAfterTrial('cn-noreact');
      const res = await reactivate(owner);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('NOTHING_TO_REACTIVATE');
    });

    it('período já acabou (job ainda não rodou) -> 409', async () => {
      const owner = await subscribedAfterTrial('cn-late');
      await paidDaysAgo(owner, 30);
      expect((await cancel(owner)).status).toBe(200);
      await updateSubscription(owner.barbershopid, `current_period_end = '${addDaysToDate(today(), -1)} 23:59:59'`);
      expect((await reactivate(owner)).body.error).toBe('NOTHING_TO_REACTIVATE');
      expect((await sub(owner)).cancel_at_period_end).toBe(1);
    });

    it('sem cartão ativo -> 409 pedindo o cartão', async () => {
      const owner = await subscribedAfterTrial('cn-nocard');
      await paidDaysAgo(owner, 30);
      expect((await cancel(owner)).status).toBe(200);
      await db.query(`UPDATE payment_card SET status = 'REPLACED' WHERE barbershopid = ?`, [owner.barbershopid]);
      const res = await reactivate(owner);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('NO_PAYMENT_METHOD');
      expect((await sub(owner)).cancel_at_period_end).toBe(1);
    });
  });
});
