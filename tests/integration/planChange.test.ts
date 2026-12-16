import { randomUUID } from 'crypto';
import db from '../../src/dbConfig/db';
import { runBillingJob } from '../../src/Jobs/BillingJob';
import { addDaysToDate, billingDate } from '../../src/Utils/BillingDates';
import { api, auth, closeDb, Owner, PASSWORD, registerOwner, uniqueEmail, uniquePhone, updateSubscription } from '../helpers/api';
import { APPROVED_CARD, AsaasSimulator } from '../helpers/asaasSimulator';
import { FakeAsaas } from '../helpers/fakeAsaas';

/** Card 13: limite do plano, troca de plano/ciclo (upgrade com diferença proporcional) e histórico de faturas. */
describe('troca de plano, limites e histórico', () => {
  const fake = new FakeAsaas();
  const sim = new AsaasSimulator(fake);
  const CPF = '52998224725';
  const TOKEN = 'token-de-teste-do-webhook-com-mais-de-32-caracteres';
  const today = () => billingDate();
  const PAYMENTS = /^\/v3\/payments$/;

  const cardBody = {
    cpfCnpj: CPF,
    card: { holderName: 'JOAO DA SILVA', number: APPROVED_CARD, expiryMonth: '12', expiryYear: '2030', ccv: '123' },
    holder: { name: 'João da Silva', email: 'joao@email.com', cpfCnpj: CPF, postalCode: '01310100', addressNumber: '150', phone: '11987654321' },
  };
  const change = (owner: Owner, planid: string, cycle = 'MONTHLY') =>
    api().post('/subscription/change-plan').set(auth(owner.token)).send({ planid, cycle });
  const createBarber = (owner: Owner) =>
    api().post('/barber').set(auth(owner.token)).send({ username: 'Barbeiro', email: uniqueEmail('pc-b'), password: PASSWORD, phone: uniquePhone() });
  const invoicesApi = (owner: Owner) => api().get('/subscription/invoices').set(auth(owner.token));

  const sub = async (owner: Owner) => ((await db.query(`SELECT * FROM subscription WHERE barbershopid = ?`, [owner.barbershopid])) as any)[0];
  const invoices = async (owner: Owner) => (await db.query(
    `SELECT p.* FROM subscription_payment p JOIN subscription s ON s.subscriptionid = p.subscriptionid
      WHERE s.barbershopid = ? ORDER BY p.created_at, p.paymentid`, [owner.barbershopid])) as any[];
  const upgradeInvoice = async (owner: Owner) => (await invoices(owner)).find((i) => i.origin === 'UPGRADE');
  const chargeCalls = () => sim.requestsTo('POST', PAYMENTS).length;

  /** Assinatura paga (trial vencido) no plano/ciclo dado, com o período de hoje até a véspera do próximo vencimento. */
  async function subscribed(tag: string, planid = 'plan_basico', cycle = 'MONTHLY') {
    const owner = await registerOwner(tag);
    await updateSubscription(owner.barbershopid, `trial_ends_at = '${addDaysToDate(today(), -1)} 23:59:59', status = 'expired'`);
    const res = await api().post('/subscription/checkout').set(auth(owner.token)).send({ planid, cycle, ...cardBody });
    expect(res.status).toBe(200);
    return owner;
  }

  /** Move o período pago: começou há `elapsed` dias e tem `total` dias (termina hoje + total - elapsed - 1). */
  async function periodOf(owner: Owner, elapsed: number, total: number) {
    const s = await sub(owner);
    const start = addDaysToDate(today(), -elapsed);
    const end = `${addDaysToDate(start, total - 1)} 23:59:59`;
    await db.query(`UPDATE subscription_payment SET period_start = ?, period_end = ? WHERE subscriptionid = ? AND origin = 'CHECKOUT'`,
      [`${start} 00:00:00`, end, s.subscriptionid]);
    await updateSubscription(owner.barbershopid, `current_period_end = '${end}'`);
  }

  async function addBarbers(owner: Owner, n: number) {
    for (let i = 0; i < n; i++) expect((await createBarber(owner)).status).toBe(201);
  }

  const webhook = (event: string, payment: any) =>
    api().post('/webhooks/asaas').set('asaas-access-token', TOKEN)
      .send({ id: `evt_${randomUUID()}`, event, dateCreated: `${today()} 10:00:00`, payment: { object: 'payment', ...JSON.parse(JSON.stringify(payment)) } });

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

  describe('limite de profissionais', () => {
    it('CT01/CT02: Básico permite o dono + 1; o 2º barbeiro recebe 403', async () => {
      const owner = await subscribed('pc-ct01');
      expect((await createBarber(owner)).status).toBe(201);
      const res = await createBarber(owner);
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({
        error: 'PLAN_LIMIT_REACHED',
        message: 'Seu plano permite até 2 profissionais (incluindo você). Faça upgrade para adicionar mais.',
      });
    });

    it('CT03: reativar acima do limite -> 403; desativar sempre pode', async () => {
      const owner = await subscribed('pc-ct03');
      const first = await createBarber(owner);
      const id = first.body.data.user.userid;
      expect((await api().patch(`/barber/${id}/deactivate`).set(auth(owner.token))).status).toBe(200);
      await addBarbers(owner, 1);
      const res = await api().patch(`/barber/${id}/reactivate`).set(auth(owner.token));
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('PLAN_LIMIT_REACHED');
      expect((await api().patch(`/barber/inexistente/reactivate`).set(auth(owner.token))).status).toBe(404);
    });

    it('CT04/RF02: trial (Premium) é ilimitado: 10º barbeiro entra', async () => {
      const owner = await registerOwner('pc-ct04');
      await addBarbers(owner, 10);
    });

    it('com downgrade agendado vale o limite do plano menor', async () => {
      const owner = await subscribed('pc-dlimit', 'plan_pro');
      expect((await change(owner, 'plan_basico')).status).toBe(200);
      expect((await createBarber(owner)).status).toBe(201);
      expect((await createBarber(owner)).body.error).toBe('PLAN_LIMIT_REACHED');
    });

    it('cadastros concorrentes não passam do limite', async () => {
      const owner = await subscribed('pc-race');
      const results = await Promise.all([1, 2, 3, 4].map(() => createBarber(owner)));
      expect(results.map((r) => r.status).sort()).toEqual([201, 403, 403, 403]);
      const rows: any = await db.query(`SELECT COUNT(*) AS c FROM users WHERE barbershopid = ? AND active = 1`, [owner.barbershopid]);
      expect(Number(rows[0].c)).toBe(2);
    });
  });

  describe('upgrade com diferença proporcional', () => {
    it('CT05: cobra a diferença dos dias restantes e muda o plano na hora; a renovação sai com o preço novo', async () => {
      const owner = await subscribed('pc-ct05');
      await periodOf(owner, 10, 30); // faltam 20 de 30 dias
      const res = await change(owner, 'plan_pro');
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ type: 'UPGRADE', result: 'APPROVED', planid: 'plan_pro', price: 89.9, charged_value: 26.67, effective_at: today() });
      expect(res.body.message).toBe('Plano alterado para Pro. Cobramos R$ 26,67, proporcional aos dias que faltam no período.');

      const up = await upgradeInvoice(owner);
      expect(up).toMatchObject({ status: 'PAID', value: '26.67', planid: 'plan_pro', period_start: `${today()} 00:00:00` });
      const attempts: any = await db.query(`SELECT origin, result FROM billing_attempt WHERE paymentid = ?`, [up.paymentid]);
      expect(attempts).toEqual([{ origin: 'UPGRADE', result: 'APPROVED' }]);
      const s = await sub(owner);
      expect(s).toMatchObject({ planid: 'plan_pro', price: '89.90', status: 'active', pending_planid: null });
      expect(s.current_period_end).toBe(up.period_end); // o período não muda
      await addBarbers(owner, 3); // limite do Pro já vale

      // Renovação: período acaba ontem → fatura com o preço do Pro.
      await periodOf(owner, 30, 30);
      await runBillingJob({ now: new Date() });
      const renewal = (await invoices(owner)).find((i) => i.origin === 'RENEWAL');
      expect(renewal).toMatchObject({ planid: 'plan_pro', value: '89.90', status: 'PAID' });
    });

    it('upgrade no 1º dia do período não colide com o período pago da fatura do checkout', async () => {
      const owner = await subscribed('pc-day1');
      const res = await change(owner, 'plan_premium');
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ planid: 'plan_premium', charged_value: 100 }); // período inteiro: 149,90 − 49,90
    });

    it('recusado -> 402, nada muda, fatura de upgrade cancelada e outra troca liberada', async () => {
      const owner = await subscribed('pc-refused');
      sim.chargeQueue.push('REFUSED');
      const res = await change(owner, 'plan_pro');
      expect(res.status).toBe(402);
      expect(res.body).toMatchObject({ error: 'PAYMENT_REFUSED', data: { result: 'REFUSED' } });
      expect(await upgradeInvoice(owner)).toMatchObject({ status: 'CANCELED', cancel_reason: 'UPGRADE_FAILED' });
      expect(await sub(owner)).toMatchObject({ planid: 'plan_basico', price: '49.90', status: 'active', past_due_since: null });
      expect((await change(owner, 'plan_pro')).status).toBe(200);
    });

    it('erro do Asaas -> 502 e a fatura não fica aberta', async () => {
      const owner = await subscribed('pc-error');
      sim.chargeQueue.push('ERROR_500');
      const res = await change(owner, 'plan_pro');
      expect(res.status).toBe(502);
      expect(res.body.error).toBe('PAYMENT_PROVIDER_ERROR');
      expect(await upgradeInvoice(owner)).toMatchObject({ status: 'CANCELED', cancel_reason: 'UPGRADE_FAILED' });
      expect((await sub(owner)).planid).toBe('plan_basico');
    });

    it('em análise -> 202; a troca fica bloqueada; aprovação pelo webhook aplica o upgrade', async () => {
      const owner = await subscribed('pc-risk');
      sim.chargeQueue.push('RISK');
      const res = await change(owner, 'plan_pro');
      expect(res.status).toBe(202);
      expect(res.body.data).toMatchObject({ type: 'UPGRADE', result: 'PENDING_ANALYSIS', planid: 'plan_basico' });
      expect((await change(owner, 'plan_premium')).body.error).toBe('CHARGE_IN_PROGRESS');

      const payment = sim.cardPayments()[sim.cardPayments().length - 1];
      payment.status = 'CONFIRMED';
      expect((await webhook('PAYMENT_CONFIRMED', payment)).status).toBe(200);
      expect(await sub(owner)).toMatchObject({ planid: 'plan_pro', price: '89.90' });
      expect(await upgradeInvoice(owner)).toMatchObject({ status: 'PAID' });
    });

    it('reprovado na análise -> fatura cancelada (não fica FAILED bloqueando a renovação), plano não muda', async () => {
      const owner = await subscribed('pc-reproved');
      sim.chargeQueue.push('RISK');
      expect((await change(owner, 'plan_pro')).status).toBe(202);
      const payment = sim.cardPayments()[sim.cardPayments().length - 1];
      payment.status = 'REPROVED_BY_RISK_ANALYSIS';
      expect((await webhook('PAYMENT_REPROVED_BY_RISK_ANALYSIS', payment)).status).toBe(200);
      expect(await upgradeInvoice(owner)).toMatchObject({ status: 'CANCELED', cancel_reason: 'UPGRADE_FAILED' });
      expect(await sub(owner)).toMatchObject({ planid: 'plan_basico', status: 'active' });
    });

    it('diferença abaixo de R$ 5,00 -> upgrade sem cobrança', async () => {
      const owner = await subscribed('pc-small');
      await periodOf(owner, 29, 30); // último dia: 40 × 1/30 = 1,33
      const calls = chargeCalls();
      const res = await change(owner, 'plan_pro');
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ type: 'UPGRADE', result: 'APPROVED', planid: 'plan_pro', charged_value: 0 });
      expect(chargeCalls()).toBe(calls);
      expect(await upgradeInvoice(owner)).toBeUndefined();
    });

    it('sem cartão ativo -> 409 e nada é criado', async () => {
      const owner = await subscribed('pc-nocard');
      await db.query(`UPDATE payment_card SET status = 'REPLACED' WHERE barbershopid = ?`, [owner.barbershopid]);
      const res = await change(owner, 'plan_pro');
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('NO_PAYMENT_METHOD');
      expect(await upgradeInvoice(owner)).toBeUndefined();
    });

    it('CT13: o preço novo é o atual da tabela', async () => {
      const owner = await subscribed('pc-ct13');
      await db.query(`UPDATE plan SET price_monthly = 159.90 WHERE planid = 'plan_premium'`);
      try {
        const res = await change(owner, 'plan_premium');
        expect(res.body.data).toMatchObject({ planid: 'plan_premium', price: 159.9, charged_value: 110 });
      } finally {
        await db.query(`UPDATE plan SET price_monthly = 149.90 WHERE planid = 'plan_premium'`);
      }
    });

    it('upgrade para um plano com limite menor que os profissionais ativos -> 409 (prévia e troca)', async () => {
      const owner = await subscribed('pc-up-limit');
      await addBarbers(owner, 1); // dono + 1
      await db.query(`UPDATE plan SET max_barbers = 1 WHERE planid = 'plan_pro'`);
      try {
        const pv = await api().get('/subscription/change-plan-preview').set(auth(owner.token)).query({ planid: 'plan_pro', cycle: 'MONTHLY' });
        expect(pv.body.error).toBe('PLAN_TOO_SMALL');
        const res = await change(owner, 'plan_pro');
        expect(res.status).toBe(409);
        expect(res.body.error).toBe('PLAN_TOO_SMALL');
        expect(await upgradeInvoice(owner)).toBeUndefined();
      } finally {
        await db.query(`UPDATE plan SET max_barbers = 6 WHERE planid = 'plan_pro'`);
      }
    });

    it('upgrade substitui uma troca agendada', async () => {
      const owner = await subscribed('pc-replace', 'plan_pro');
      expect((await change(owner, 'plan_basico')).status).toBe(200);
      expect((await change(owner, 'plan_premium')).body.data).toMatchObject({ planid: 'plan_premium', pending_planid: null, pending_price: null });
    });

    it('estorno da diferença pelo webhook não suspende (o período foi pago)', async () => {
      const owner = await subscribed('pc-refund');
      await periodOf(owner, 10, 30);
      expect((await change(owner, 'plan_pro')).status).toBe(200);
      const up = await upgradeInvoice(owner);
      const payment = sim.payments.get(up.asaas_payment_id)!;
      payment.status = 'REFUNDED';
      payment.refunds = [{ status: 'DONE', value: payment.value }];
      expect((await webhook('PAYMENT_REFUNDED', payment)).status).toBe(200);
      expect(await upgradeInvoice(owner)).toMatchObject({ status: 'CANCELED', cancel_reason: 'REFUND' });
      expect((await sub(owner)).status).toBe('active');
    });

    it('arrependimento depois de um upgrade estorna a compra e a diferença', async () => {
      const owner = await subscribed('pc-regret');
      await periodOf(owner, 2, 30);
      expect((await change(owner, 'plan_pro')).status).toBe(200);
      const preview = await api().get('/subscription/cancel-preview').set(auth(owner.token));
      expect(preview.body.data).toMatchObject({ type: 'REFUND', refund_value: 87.23 });

      const res = await api().post('/subscription/cancel').set(auth(owner.token)).send({ reason: 'PRICE' });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ type: 'REFUND', refunded_value: 87.23, status: 'canceled' });
      expect(sim.requestsTo('POST', /\/refund$/)).toHaveLength(2);
      const all = await invoices(owner);
      expect(all.map((i) => [i.origin, i.status, i.cancel_reason, i.refunded_value]).sort()).toEqual([
        ['CHECKOUT', 'CANCELED', 'REFUND', '49.90'],
        ['UPGRADE', 'CANCELED', 'REFUND', '37.33'],
      ]);
    });

    it('job cancela fatura de upgrade esquecida em aberto (sem remessa pendente)', async () => {
      const owner = await subscribed('pc-stale');
      const s = await sub(owner);
      const pid = randomUUID().slice(0, 30);
      await db.query(
        `INSERT INTO subscription_payment (paymentid, subscriptionid, origin, planid, cycle, value, status, due_date, period_start, period_end, created_at)
         VALUES (?, ?, 'UPGRADE', 'plan_pro', 'MONTHLY', 20, 'ISSUED', ?, ?, ?, NOW() - INTERVAL 2 HOUR)`,
        [pid, s.subscriptionid, today(), `${today()} 00:00:00`, s.current_period_end]
      );
      await runBillingJob({ now: new Date() });
      expect(await upgradeInvoice(owner)).toMatchObject({ status: 'CANCELED', cancel_reason: 'UPGRADE_FAILED' });
    });
  });

  describe('troca agendada', () => {
    it('CT06/CT08: downgrade agenda; o plano muda quando a próxima fatura é paga', async () => {
      const owner = await subscribed('pc-ct06', 'plan_pro');
      await addBarbers(owner, 1);
      const calls = chargeCalls();
      const res = await change(owner, 'plan_basico');
      expect(res.status).toBe(200);
      const s = await sub(owner);
      const effective = addDaysToDate(s.current_period_end.slice(0, 10), 1);
      expect(res.body.message).toBe(`Plano alterado para Básico a partir de ${effective.split('-').reverse().join('/')}.`);
      expect(res.body.data).toMatchObject({ type: 'SCHEDULED', planid: 'plan_pro', price: 89.9, pending_planid: 'plan_basico', pending_cycle: null, pending_price: 49.9, effective_at: effective });
      expect(chargeCalls()).toBe(calls);
      const details = (await api().get('/subscription').set(auth(owner.token))).body.data;
      expect(details.pending_plan).toEqual({ planid: 'plan_basico', name: 'Básico', max_barbers: 2, cycle: 'MONTHLY', price: 49.9, effective_at: effective });

      await periodOf(owner, 30, 30);
      await runBillingJob({ now: new Date() });
      expect((await invoices(owner)).find((i) => i.origin === 'RENEWAL')).toMatchObject({ planid: 'plan_basico', value: '49.90', status: 'PAID' });
      expect(await sub(owner)).toMatchObject({ planid: 'plan_basico', price: '49.90', pending_planid: null, pending_cycle: null, pending_price: null });
    });

    it('CT07: downgrade com profissionais demais -> 409 pedindo para desativar', async () => {
      const owner = await subscribed('pc-ct07', 'plan_pro');
      await addBarbers(owner, 3);
      const res = await change(owner, 'plan_basico');
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: 'PLAN_TOO_SMALL', message: 'Desative 2 profissional(is) antes de mudar para este plano.' });
      expect((await sub(owner)).pending_planid).toBeNull();
    });

    it('CT09: mensal -> anual agenda; a próxima fatura sai anual, com período de 1 ano', async () => {
      const owner = await subscribed('pc-ct09', 'plan_pro');
      const res = await change(owner, 'plan_pro', 'YEARLY');
      expect(res.body.data).toMatchObject({ type: 'SCHEDULED', pending_planid: null, pending_cycle: 'YEARLY', pending_price: 899 });
      expect(res.body.message).toContain('Pro anual');

      await periodOf(owner, 30, 30);
      await runBillingJob({ now: new Date() });
      const renewal = (await invoices(owner)).find((i) => i.origin === 'RENEWAL');
      expect(renewal).toMatchObject({ cycle: 'YEARLY', value: '899.00', status: 'PAID', period_start: `${today()} 00:00:00` });
      expect(renewal.period_end.slice(0, 10)).toBe(addDaysToDate(`${Number(today().slice(0, 4)) + 1}${today().slice(4)}`, -1));
      expect(await sub(owner)).toMatchObject({ cycle: 'YEARLY', price: '899.00', pending_cycle: null, pending_price: null });
    });

    it('RF04: voltar ao plano atual desfaz a troca e mantém o preço congelado; repetir sem pendência -> 409', async () => {
      const owner = await subscribed('pc-revert', 'plan_pro');
      await updateSubscription(owner.barbershopid, `price = 79.90`);
      expect((await change(owner, 'plan_basico')).status).toBe(200);
      const res = await change(owner, 'plan_pro');
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ type: 'REVERTED', planid: 'plan_pro', price: 79.9, pending_planid: null, pending_price: null, effective_at: null });
      expect(res.body.message).toBe('Troca cancelada. Você continua no plano Pro.');
      const again = await change(owner, 'plan_pro');
      expect(again.status).toBe(409);
      expect(again.body.error).toBe('SAME_PLAN');
    });

    it('RF04: uma troca nova substitui a pendente', async () => {
      const owner = await subscribed('pc-swap', 'plan_pro');
      expect((await change(owner, 'plan_basico')).status).toBe(200);
      const res = await change(owner, 'plan_pro', 'YEARLY');
      expect(res.body.data).toMatchObject({ pending_planid: null, pending_cycle: 'YEARLY', pending_price: 899 });
    });

    it('troca de ciclo para um plano maior também é agendada (sem cobrança agora)', async () => {
      const owner = await subscribed('pc-cycleup');
      const calls = chargeCalls();
      const res = await change(owner, 'plan_premium', 'YEARLY');
      expect(res.body.data).toMatchObject({ type: 'SCHEDULED', planid: 'plan_basico', pending_planid: 'plan_premium', pending_cycle: 'YEARLY', pending_price: 1499 });
      expect(chargeCalls()).toBe(calls);
    });
  });

  describe('com a renovação em aberto (decisão D27-e)', () => {
    /** Período vencido ontem e renovação de hoje já gerada; com `refused`, a 1ª cobrança foi recusada (past_due). */
    async function withOpenRenewal(tag: string, opts: { planid?: string; refused?: boolean } = {}) {
      const owner = await subscribed(tag, opts.planid ?? 'plan_pro');
      await periodOf(owner, 30, 30);
      await runBillingJob({ routine: 'faturamento' });
      if (opts.refused) {
        sim.chargeQueue.push('REFUSED');
        await runBillingJob({ routine: 'cobranca' });
        expect((await sub(owner)).status).toBe('past_due');
      }
      return owner;
    }
    const renewals = async (owner: Owner) => (await invoices(owner)).filter((i) => i.origin === 'RENEWAL');
    const open = async (owner: Owner) => {
      const list = (await renewals(owner)).filter((i) => ['ISSUED', 'FAILED'].includes(i.status));
      expect(list).toHaveLength(1);
      return list[0];
    };

    it('downgrade: cancela a fatura e gera outra com o plano novo, sem cobrar na hora; paga, o plano muda', async () => {
      const owner = await withOpenRenewal('pc-e-down');
      const old = await open(owner);
      const calls = chargeCalls();

      const pv = await api().get('/subscription/change-plan-preview').query({ planid: 'plan_basico', cycle: 'MONTHLY' }).set(auth(owner.token));
      expect(pv.body.data).toMatchObject({ type: 'SCHEDULED', charge_value: 0, effective_at: today(), replaces_invoice: true });
      expect((await open(owner)).paymentid).toBe(old.paymentid); // a prévia não grava

      const res = await change(owner, 'plan_basico');
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ type: 'SCHEDULED', pending_planid: 'plan_basico', planid: 'plan_pro' });
      expect(res.body.message ?? res.body.data.message).toMatch(/refeita/);
      expect(chargeCalls()).toBe(calls);

      const before = (await renewals(owner)).find((i) => i.paymentid === old.paymentid);
      expect(before).toMatchObject({ status: 'CANCELED', cancel_reason: 'PLAN_CHANGED', next_attempt_at: null });
      const fresh = await open(owner);
      expect(fresh).toMatchObject({ status: 'ISSUED', planid: 'plan_basico', due_date: old.due_date, period_start: old.period_start, period_end: old.period_end, next_attempt_at: old.next_attempt_at });
      expect(Number(fresh.value)).toBe(49.9);

      await runBillingJob({ routine: 'cobranca' });
      expect(chargeCalls()).toBe(calls + 1);
      expect(await sub(owner)).toMatchObject({ status: 'active', planid: 'plan_basico', pending_planid: null, pending_price: null, current_period_end: old.period_end });
    });

    it('upgrade: não cobra diferença; a renovação sai com o preço do plano maior', async () => {
      const owner = await withOpenRenewal('pc-e-up', { planid: 'plan_basico' });
      const calls = chargeCalls();
      expect((await change(owner, 'plan_pro')).body.data).toMatchObject({ type: 'SCHEDULED', charged_value: null, planid: 'plan_basico' });
      expect(chargeCalls()).toBe(calls);
      expect(await upgradeInvoice(owner)).toBeUndefined();
      expect(Number((await open(owner)).value)).toBe(89.9);
      await runBillingJob({ routine: 'cobranca' });
      expect((await sub(owner)).planid).toBe('plan_pro');
    });

    it('troca de ciclo: a fatura nova cobre 1 ano', async () => {
      const owner = await withOpenRenewal('pc-e-cycle');
      expect((await change(owner, 'plan_pro', 'YEARLY')).status).toBe(200);
      const inv = await open(owner);
      expect(inv).toMatchObject({ cycle: 'YEARLY', due_date: today() });
      expect(Number(inv.value)).toBe(899);
      expect(Number(inv.period_end.slice(0, 4))).toBeGreaterThan(Number(today().slice(0, 4)));
      await runBillingJob({ routine: 'cobranca' });
      expect(await sub(owner)).toMatchObject({ cycle: 'YEARLY', pending_cycle: null, current_period_end: inv.period_end });
    });

    it('desfazer: a fatura volta ao plano atual, com o preço congelado', async () => {
      const owner = await withOpenRenewal('pc-e-undo');
      await updateSubscription(owner.barbershopid, `price = 79.90`);
      await change(owner, 'plan_basico');
      expect((await change(owner, 'plan_pro')).body.data).toMatchObject({ type: 'REVERTED', pending_planid: null });
      const inv = await open(owner);
      expect(inv.planid).toBe('plan_pro');
      expect(Number(inv.value)).toBe(79.9);
      expect((await change(owner, 'plan_pro')).body.error).toBe('SAME_PLAN');
    });

    it('em atraso (past_due): troca, mantém o calendário de tentativas e continua em atraso até pagar', async () => {
      const owner = await withOpenRenewal('pc-e-due', { refused: true });
      const old = await open(owner);
      expect(old.next_attempt_at).toBe(`${addDaysToDate(today(), 1)} 00:00:00`);
      expect((await change(owner, 'plan_basico')).status).toBe(200);
      expect(await open(owner)).toMatchObject({ planid: 'plan_basico', due_date: old.due_date, next_attempt_at: old.next_attempt_at });
      expect((await sub(owner)).status).toBe('past_due');

      const put = await api().put('/billing/payment-method').set(auth(owner.token)).send(cardBody); // cobra a fatura nova na hora
      expect(put.body.data.charge).toMatchObject({ result: 'APPROVED' });
      expect(await sub(owner)).toMatchObject({ status: 'active', planid: 'plan_basico' });
    });

    it('em atraso: trocar várias vezes não ganha prazo; o último dia do calendário suspende', async () => {
      const owner = await withOpenRenewal('pc-e-abuse', { refused: true });
      await change(owner, 'plan_basico');
      await change(owner, 'plan_premium');
      sim.chargeQueue.push('REFUSED');
      await runBillingJob({ routine: 'cobranca', now: new Date(Date.now() + 6 * 24 * 3600_000) });
      expect((await sub(owner)).status).toBe('suspended');
      expect((await change(owner, 'plan_basico')).body.error).toBe('PAYMENT_OVERDUE');
    });

    it('profissionais demais para o plano menor -> 409 e a fatura não muda', async () => {
      const owner = await withOpenRenewal('pc-e-fit');
      await addBarbers(owner, 3);
      const old = await open(owner);
      expect((await change(owner, 'plan_basico')).body.error).toBe('PLAN_TOO_SMALL');
      expect((await open(owner)).paymentid).toBe(old.paymentid);
      expect((await sub(owner)).pending_planid).toBeNull();
    });

    it('cobrança sem resposta ou em curso -> 409 e nada muda', async () => {
      const owner = await withOpenRenewal('pc-e-busy');
      const old = await open(owner);
      const busy = await db.withLock(`charge:${old.paymentid}`, 0, () => change(owner, 'plan_basico'));
      expect(busy.acquired && busy.result.body.error).toBe('CHARGE_IN_PROGRESS');
      expect((await sub(owner)).pending_planid).toBeNull();

      sim.chargeQueue.push('RISK');
      await runBillingJob({ routine: 'cobranca' });
      expect((await change(owner, 'plan_basico')).body.error).toBe('CHARGE_IN_PROGRESS');
      expect((await open(owner)).paymentid).toBe(old.paymentid);
    });
  });

  describe('quando não pode trocar', () => {
    it('período acabou e a renovação ainda não saiu -> 409', async () => {
      const owner = await subscribed('pc-due');
      await periodOf(owner, 30, 30);
      expect((await change(owner, 'plan_pro')).body.error).toBe('CHARGE_IN_PROGRESS');
    });

    it.each([
      ['trialing', '', 'USE_CHECKOUT'],
      ['expired', "status = 'expired'", 'USE_CHECKOUT'],
      ['canceled', "status = 'canceled'", 'USE_CHECKOUT'],
      ['suspended', "status = 'suspended'", 'PAYMENT_OVERDUE'],
      ['comped', "status = 'comped'", 'COMPED_ACCOUNT'],
    ])('CT11: em %s -> 409 %s', async (_, setSql, code) => {
      const owner = await registerOwner('pc-ct11');
      if (setSql) await updateSubscription(owner.barbershopid, setSql);
      const res = await change(owner, 'plan_pro');
      expect(res.status).toBe(409);
      expect(res.body.error).toBe(code);
    });

    it('cancelamento agendado -> 409 pedindo para reativar', async () => {
      const owner = await subscribed('pc-cancel');
      await updateSubscription(owner.barbershopid, `cancel_at_period_end = 1, first_paid_at = '2026-01-01 10:00:00'`);
      expect((await change(owner, 'plan_pro')).body.error).toBe('CANCEL_SCHEDULED');
    });

    it.each([
      [{ planid: 'plan_pro' }, 'INVALID_CYCLE'],
      [{ planid: 'plan_pro', cycle: 'WEEKLY' }, 'INVALID_CYCLE'],
      [{ cycle: 'MONTHLY' }, 'INVALID_PLAN'],
      [{ planid: 'xxx', cycle: 'MONTHLY' }, 'INVALID_PLAN'],
    ])('dados inválidos %j -> 400 %s', async (body, code) => {
      const owner = await registerOwner('pc-400');
      const res = await api().post('/subscription/change-plan').set(auth(owner.token)).send(body);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe(code);
    });

    it('RF08: com outra operação de pagamento em andamento -> 409', async () => {
      const owner = await subscribed('pc-lock');
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      let signal!: () => void;
      const acquired = new Promise<void>((r) => (signal = r));
      const holder = db.withLock(`checkout:${owner.barbershopid}`, 0, async () => { signal(); await held; });
      await acquired;
      const res = await change(owner, 'plan_pro');
      release();
      await holder;
      expect(res.body.error).toBe('CHECKOUT_IN_PROGRESS');
    });

    it('barber recebe 403 na troca e no histórico', async () => {
      const owner = await subscribed('pc-barber', 'plan_pro');
      const email = uniqueEmail('pc-barber');
      await api().post('/barber').set(auth(owner.token)).send({ username: 'Barbeiro', email, password: PASSWORD, phone: uniquePhone() });
      const token = (await api().post('/login').send({ email, password: PASSWORD })).body.data.token;
      expect((await api().post('/subscription/change-plan').set(auth(token)).send({ planid: 'plan_premium', cycle: 'MONTHLY' })).status).toBe(403);
      expect((await api().get('/subscription/invoices').set(auth(token))).status).toBe(403);
    });
  });

  describe('prévia da troca (card 15)', () => {
    const preview = (token: string, planid?: string, cycle?: string) =>
      api().get('/subscription/change-plan-preview').set(auth(token)).query({ ...(planid ? { planid } : {}), ...(cycle ? { cycle } : {}) });
    const snapshot = async (owner: Owner) => ({ sub: await sub(owner), invoices: (await invoices(owner)).length, charges: chargeCalls() });

    it('upgrade: mostra o valor e o cartão, não grava nada, e bate com o que a troca cobra', async () => {
      const owner = await subscribed('pc-pv-up');
      await periodOf(owner, 10, 30);
      const before = await snapshot(owner);
      const res = await preview(owner.token, 'plan_pro', 'MONTHLY');
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        type: 'UPGRADE', planid: 'plan_pro', plan_name: 'Pro', cycle: 'MONTHLY', price: 89.9, charge_value: 26.67,
        effective_at: today(), card: { brand: expect.any(String), last4: APPROVED_CARD.slice(-4) }, replaces_invoice: false,
        message: 'Cobraremos R$ 26,67 agora, proporcional aos dias que faltam no período. O plano muda para Pro assim que o pagamento for aprovado.',
      });
      expect(await snapshot(owner)).toEqual(before);
      expect((await change(owner, 'plan_pro')).body.data.charged_value).toBe(res.body.data.charge_value);
    });

    it('upgrade abaixo de R$ 5,00: sem cobrança e sem cartão', async () => {
      const owner = await subscribed('pc-pv-small');
      await periodOf(owner, 29, 30);
      const res = await preview(owner.token, 'plan_pro', 'MONTHLY');
      expect(res.body.data).toMatchObject({ type: 'UPGRADE', charge_value: 0, card: null, message: 'O plano muda para Pro na hora, sem cobrança adicional.' });
    });

    it('upgrade com cobrança e sem cartão -> 409 NO_PAYMENT_METHOD', async () => {
      const owner = await subscribed('pc-pv-nocard');
      await db.query(`UPDATE payment_card SET status = 'REPLACED' WHERE barbershopid = ?`, [owner.barbershopid]);
      expect((await preview(owner.token, 'plan_pro', 'MONTHLY')).body.error).toBe('NO_PAYMENT_METHOD');
    });

    it('downgrade e troca de ciclo: agendados, com a data em que valem; nada é gravado', async () => {
      const owner = await subscribed('pc-pv-down', 'plan_pro');
      const before = await snapshot(owner);
      const effective = addDaysToDate(before.sub.current_period_end.slice(0, 10), 1);
      const down = await preview(owner.token, 'plan_basico', 'MONTHLY');
      expect(down.body.data).toMatchObject({
        type: 'SCHEDULED', planid: 'plan_basico', price: 49.9, charge_value: 0, card: null, effective_at: effective,
        message: `Plano alterado para Básico a partir de ${effective.split('-').reverse().join('/')}.`,
      });
      const yearly = await preview(owner.token, 'plan_premium', 'YEARLY');
      expect(yearly.body.data).toMatchObject({ type: 'SCHEDULED', cycle: 'YEARLY', price: 1499, effective_at: effective });
      expect(yearly.body.data.message).toContain('Premium anual');
      expect(await snapshot(owner)).toEqual(before);
    });

    it('plano atual: com troca agendada -> REVERTED; sem troca -> 409 SAME_PLAN', async () => {
      const owner = await subscribed('pc-pv-same', 'plan_pro');
      expect((await preview(owner.token, 'plan_pro', 'MONTHLY')).body.error).toBe('SAME_PLAN');
      expect((await change(owner, 'plan_basico')).status).toBe(200);
      const res = await preview(owner.token, 'plan_pro', 'MONTHLY');
      expect(res.body.data).toMatchObject({ type: 'REVERTED', effective_at: null, message: 'A troca agendada será cancelada e você continua no plano Pro.' });
      expect((await sub(owner)).pending_planid).toBe('plan_basico');
    });

    it('mesmas recusas da troca: plano pequeno, trial, entrada inválida e barber', async () => {
      const owner = await subscribed('pc-pv-err', 'plan_pro');
      await addBarbers(owner, 3);
      expect((await preview(owner.token, 'plan_basico', 'MONTHLY')).body).toMatchObject({ error: 'PLAN_TOO_SMALL', message: 'Desative 2 profissional(is) antes de mudar para este plano.' });
      expect((await preview(owner.token, 'plan_x', 'MONTHLY')).status).toBe(400);
      expect((await preview(owner.token, 'plan_pro', 'WEEKLY')).body.error).toBe('INVALID_CYCLE');
      expect((await preview(owner.token)).status).toBe(400);

      const trial = await registerOwner('pc-pv-trial');
      expect((await preview(trial.token, 'plan_pro', 'MONTHLY')).body.error).toBe('USE_CHECKOUT');

      const email = uniqueEmail('pc-pv-barber');
      await api().post('/barber').set(auth(trial.token)).send({ username: 'Barbeiro', email, password: PASSWORD, phone: uniquePhone() });
      const token = (await api().post('/login').send({ email, password: PASSWORD })).body.data.token;
      expect((await preview(token, 'plan_pro', 'MONTHLY')).status).toBe(403);
    });
  });

  describe('histórico de faturas', () => {
    it('CT12: faturas das mais recentes para as mais antigas, sem tentativas de cobrança (D27-i) e sem ids do Asaas', async () => {
      const owner = await subscribed('pc-ct12');
      await periodOf(owner, 30, 30);
      sim.chargeQueue.push('REFUSED');
      await runBillingJob({ now: new Date() });
      expect((await api().put('/billing/payment-method').set(auth(owner.token)).send(cardBody)).body.data.charge).toMatchObject({ result: 'APPROVED' });

      const res = await invoicesApi(owner);
      expect(res.status).toBe(200);
      expect(res.body.message).toBe('Faturas');
      const [renewal, checkout] = res.body.data;
      expect(renewal).toMatchObject({
        origin: 'RENEWAL', plan_name: 'Básico', cycle: 'MONTHLY', status: 'PAID', value: 49.9, paid_value: 49.9, refunded_value: 0,
        due_date: today(), next_attempt_at: null,
      });
      expect(renewal.receipt_url).toMatch(/^https:\/\//);
      expect(checkout).toMatchObject({ origin: 'CHECKOUT', status: 'PAID' });

      const json = JSON.stringify(res.body);
      for (const i of await invoices(owner)) expect(json).not.toContain(i.asaas_payment_id);
      for (const key of ['attempts', 'asaas_', 'token', 'payload', 'cardid', 'subscriptionid', 'error_code', 'http_status']) expect(json).not.toContain(`"${key}`);
    });

    it('barbearia sem faturas -> lista vazia', async () => {
      const owner = await registerOwner('pc-empty');
      expect((await invoicesApi(owner)).body).toEqual({ success: true, message: 'Faturas', data: [] });
    });
  });
});
