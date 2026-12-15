import { randomUUID } from 'crypto';
import db from '../../src/dbConfig/db';
import { AsaasGateway } from '../../src/Integration/Asaas';
import { BillingEngine } from '../../src/Service/BillingEngine';
import { BillingError } from '../../src/Service/BillingError';
import { CardService, SaveCardInput } from '../../src/Service/CardService';
import { invalidateSubscriptionCache } from '../../src/Service/SubscriptionService';
import { closeDb, Owner, registerOwner, updateSubscription } from '../helpers/api';
import { APPROVED_CARD, AsaasSimulator, REFUSED_CARDS } from '../helpers/asaasSimulator';
import { FakeAsaas } from '../helpers/fakeAsaas';

/** Card 07: dados de pagamento (tokenização) e motor de cobrança com remessas. */
describe('motor de cobrança e remessas', () => {
  const fake = new FakeAsaas();
  const sim = new AsaasSimulator(fake);
  const gateway = new AsaasGateway();
  const cards = new CardService(gateway);
  const engine = new BillingEngine(gateway);
  const CPF = '52998224725';

  const cardInput = (owner: Owner, number = APPROVED_CARD, extra: Partial<SaveCardInput> = {}): SaveCardInput => ({
    barbershopid: owner.barbershopid,
    userid: owner.userid,
    cpfCnpj: CPF,
    card: { holderName: 'JOAO DA SILVA', number, expiryMonth: '12', expiryYear: '2030', ccv: '123' },
    holder: { name: 'João da Silva', email: 'joao@email.com', cpfCnpj: CPF, postalCode: '01310-100', addressNumber: '150', phone: '(11) 98765-4321' },
    remoteIp: '187.10.10.10',
    ...extra,
  });
  const sub = async (owner: Owner) => ((await db.query(`SELECT * FROM subscription WHERE barbershopid = ?`, [owner.barbershopid])) as any)[0];
  const invoice = async (paymentid: string) => ((await db.query(`SELECT * FROM subscription_payment WHERE paymentid = ?`, [paymentid])) as any)[0];
  const attempts = async (paymentid: string) => (await db.query(`SELECT * FROM billing_attempt WHERE paymentid = ? ORDER BY attempt_number`, [paymentid])) as any[];

  async function createInvoice(owner: Owner, fields: Record<string, unknown> = {}) {
    const s = await sub(owner);
    const row = {
      paymentid: randomUUID().slice(0, 30), subscriptionid: s.subscriptionid, origin: 'RENEWAL', planid: 'plan_pro', cycle: 'MONTHLY',
      value: 89.9, status: 'ISSUED', due_date: '2027-01-12', period_start: '2027-01-12 00:00:00', period_end: '2027-02-11 23:59:59', ...fields,
    };
    const cols = Object.keys(row);
    await db.query(`INSERT INTO subscription_payment (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, Object.values(row));
    return row.paymentid as string;
  }

  /** Barbearia ativa, com cartão embarcado e uma fatura de renovação em aberto. */
  async function activeWithInvoice(prefix: string, fields: Record<string, unknown> = {}) {
    const owner = await registerOwner(prefix);
    await cards.saveCard(cardInput(owner));
    await updateSubscription(owner.barbershopid, `status = 'active', planid = 'plan_pro', price = 89.90, current_period_end = '2027-01-11 23:59:59', sale_date = '2026-12-12 10:00:00', first_paid_at = '2026-12-12 10:00:00', billing_anchor_day = 12`);
    return { owner, paymentid: await createInvoice(owner, fields) };
  }

  beforeAll(async () => {
    process.env.ASAAS_API_URL = await fake.start();
    process.env.ASAAS_API_KEY = 'chave_de_teste';
  });
  beforeEach(() => {
    sim.reset();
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

  /* ------------------------------ Dados de pagamento ------------------------------ */

  describe('dados de pagamento (tokenização)', () => {
    it('CT01: guarda token, bandeira, 4 dígitos e titular; nunca o número, a validade ou o CVV', async () => {
      const owner = await registerOwner('be-ct01');
      const card = await cards.saveCard(cardInput(owner));
      expect(card.toPublic()).toMatchObject({
        brand: 'MASTERCARD', last4: '8275', holder_name: 'JOAO DA SILVA',
        holder: { name: 'João da Silva', email: 'joao@email.com', cpfCnpj: CPF, postalCode: '01310100', addressNumber: '150', phone: '11987654321' },
      });
      const [row]: any = await db.query(`SELECT * FROM payment_card WHERE barbershopid = ?`, [owner.barbershopid]);
      expect(row).toMatchObject({ status: 'ACTIVE', remote_ip: '187.10.10.10', created_by: owner.userid });
      expect(row.asaas_card_token).toMatch(/^tok_/);
      expect(JSON.stringify(row)).not.toContain(APPROVED_CARD);
      expect(JSON.stringify(row)).not.toMatch(/"(12\/2030|2030|123)"/);
      // o customer foi criado e o CPF da barbearia gravado
      expect((await sub(owner)).asaas_customer_id).toMatch(/^cus_/);
      const tokenize = sim.requestsTo('POST', /tokenizeCreditCard/)[0].body;
      expect(tokenize).toMatchObject({ remoteIp: '187.10.10.10', creditCardHolderInfo: { postalCode: '01310100', phone: '11987654321' } });
    });

    it('CT02: trocar o cartão: anterior REPLACED, novo ACTIVE, mesmo customer', async () => {
      const owner = await registerOwner('be-ct02');
      await cards.saveCard(cardInput(owner));
      await cards.saveCard(cardInput(owner, '4539656048392220'));
      const rows: any = await db.query(`SELECT status, last4 FROM payment_card WHERE barbershopid = ? ORDER BY created_at, status`, [owner.barbershopid]);
      expect(rows).toEqual(expect.arrayContaining([{ status: 'REPLACED', last4: '8275' }, { status: 'ACTIVE', last4: '2220' }]));
      expect(sim.customers.size).toBe(1);
    });

    it.each(REFUSED_CARDS)('CT03: cartão recusado na tokenização (%s): REJECTED com o erro, cartão anterior mantido, 402', async (number) => {
      const owner = await registerOwner(`be-ct03-${number.slice(-4)}`);
      await cards.saveCard(cardInput(owner));
      const err = await cards.saveCard(cardInput(owner, number)).catch((e) => e);
      expect(err).toBeInstanceOf(BillingError);
      expect(err).toMatchObject({ httpStatus: 402, code: 'CARD_REJECTED', message: expect.stringMatching(/não autorizada/) });
      const rows: any = await db.query(`SELECT status, last4, error_code, asaas_card_token FROM payment_card WHERE barbershopid = ? ORDER BY status`, [owner.barbershopid]);
      expect(rows).toEqual([
        { status: 'ACTIVE', last4: '8275', error_code: null, asaas_card_token: expect.stringMatching(/^tok_/) },
        { status: 'REJECTED', last4: number.slice(-4), error_code: 'invalid_action', asaas_card_token: null },
      ]);
    });

    it('D27-c: sem variáveis no .env valem 2 envios em 24 h, com 1 h entre eles', async () => {
      delete process.env.BILLING_MAX_CARD_SUBMISSIONS_PER_DAY;
      delete process.env.BILLING_CARD_MIN_INTERVAL_MINUTES;
      const owner = await registerOwner('be-d27c');
      const age = (minutes: number) =>
        db.query(`UPDATE payment_card SET created_at = created_at - INTERVAL ? MINUTE WHERE barbershopid = ?`, [minutes, owner.barbershopid]);
      const blocked = (message: RegExp) =>
        expect(cards.saveCard(cardInput(owner))).rejects.toMatchObject({ httpStatus: 429, code: 'TOO_MANY_CARD_ATTEMPTS', message: expect.stringMatching(message) });

      await cards.saveCard(cardInput(owner));
      await blocked(/^Aguarde (1 h|60 min) para enviar/);
      await age(50);
      await blocked(/^Aguarde (9|10) min para enviar/);
      await age(11);
      await cards.saveCard(cardInput(owner)); // 2º, 1 h depois

      await age(61);
      await blocked(/^Limite de envios de cartão em 24 horas atingido\. Tente novamente em 2[12] h\.$/);
      await age(22 * 60); // o 1º saiu da janela de 24 h
      await cards.saveCard(cardInput(owner));
    });

    it('CT04: limite diário de envios (conta os recusados) -> 429 sem chamar o Asaas', async () => {
      process.env.BILLING_MAX_CARD_SUBMISSIONS_PER_DAY = '2';
      const owner = await registerOwner('be-ct04');
      await cards.saveCard(cardInput(owner, REFUSED_CARDS[0])).catch(() => undefined);
      await cards.saveCard(cardInput(owner));
      const before = sim.requestsTo('POST', /tokenizeCreditCard/).length;
      await expect(cards.saveCard(cardInput(owner))).rejects.toMatchObject({ httpStatus: 429, code: 'TOO_MANY_CARD_ATTEMPTS' });
      expect(sim.requestsTo('POST', /tokenizeCreditCard/).length).toBe(before);
    });

    it.each([
      ['número com Luhn inválido', { card: { holderName: 'X', number: '5263837253278276', expiryMonth: '12', expiryYear: '2030', ccv: '123' } }, /Número do cartão/],
      ['validade vencida', { card: { holderName: 'X', number: APPROVED_CARD, expiryMonth: '01', expiryYear: '2020', ccv: '123' } }, /Validade/],
      ['CVV com 2 dígitos', { card: { holderName: 'X', number: APPROVED_CARD, expiryMonth: '12', expiryYear: '2030', ccv: '12' } }, /segurança/],
      ['CEP com 7 dígitos', { holder: { name: 'J', email: 'j@x.com', cpfCnpj: CPF, postalCode: '0131010', addressNumber: '1', phone: '11987654321' } }, /CEP/],
      ['CPF da barbearia inválido', { cpfCnpj: '11111111111' }, /barbearia/],
      ['sem cartão', { card: undefined }, /cartão/],
    ])('validação local: %s -> 400 sem chamar o Asaas', async (_name, override, message) => {
      const owner = await registerOwner('be-val');
      await expect(cards.saveCard({ ...cardInput(owner), ...(override as any) })).rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_PAYMENT_DATA', message: expect.stringMatching(message) });
      expect(fake.requests).toHaveLength(0);
    });

    it('cortesia não cadastra dados de pagamento', async () => {
      const owner = await registerOwner('be-comped');
      await updateSubscription(owner.barbershopid, `status = 'comped'`);
      await expect(cards.saveCard(cardInput(owner))).rejects.toMatchObject({ httpStatus: 409, code: 'COMPED_ACCOUNT' });
    });

    it('dois cadastros simultâneos: um passa, o outro 409, e só um cartão ativo', async () => {
      const owner = await registerOwner('be-card-lock');
      fake.delayMs = 120;
      const results = await Promise.allSettled([cards.saveCard(cardInput(owner)), cards.saveCard(cardInput(owner))]);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'CARD_IN_PROGRESS' });
      const active: any = await db.query(`SELECT COUNT(*) AS c FROM payment_card WHERE barbershopid = ? AND status = 'ACTIVE'`, [owner.barbershopid]);
      expect(Number(active[0].c)).toBe(1);
    });
  });

  /* --------------------------------- Cobrança --------------------------------- */

  describe('cobrança', () => {
    it('CT05: aprovada -> remessa APPROVED, fatura PAID com valores, assinatura ativa com o período', async () => {
      const { owner, paymentid } = await activeWithInvoice('be-ct05');
      const out = await engine.charge(paymentid, 'SCHEDULED');
      expect(out).toMatchObject({ result: 'APPROVED', attemptNumber: 1, message: null, invoiceStatus: 'PAID' });

      const [a] = await attempts(paymentid);
      expect(a).toMatchObject({ result: 'APPROVED', origin: 'SCHEDULED', card_brand: 'MASTERCARD', card_last4: '8275', value: '89.90', http_status: 200, resolved_by: 'SYNC', error_code: null });
      expect(a.asaas_payment_id).toMatch(/^pay_/);
      expect(a.request_payload).toMatchObject({ value: 89.9, externalReference: a.attemptid });
      expect(JSON.stringify(a.request_payload) + JSON.stringify(a.response_payload)).not.toMatch(/tok_/); // token nunca gravado
      expect(a.duration_ms).toBeGreaterThanOrEqual(0);

      // o Asaas recebeu o attemptid como externalReference e o IP de quem embarcou o cartão
      const sent = sim.requestsTo('POST', /^\/v3\/payments$/)[0].body;
      expect(sent).toMatchObject({ externalReference: a.attemptid, remoteIp: '187.10.10.10', billingType: 'CREDIT_CARD', value: 89.9 });

      expect(await invoice(paymentid)).toMatchObject({ status: 'PAID', asaas_status: 'CONFIRMED', paid_value: '89.90', net_value: '83.79', asaas_payment_id: a.asaas_payment_id, next_attempt_at: null });
      expect((await invoice(paymentid)).receipt_url).toMatch(/comprovantes/);
      // renovação: mesma venda e mesmo dia de cobrança
      expect(await sub(owner)).toMatchObject({ status: 'active', current_period_end: '2027-02-11 23:59:59', sale_date: '2026-12-12 10:00:00', first_paid_at: '2026-12-12 10:00:00', billing_anchor_day: 12 });
    });

    it('CT06: recusada numa renovação -> remessa REFUSED com código e mensagem, fatura FAILED, past_due', async () => {
      const { owner, paymentid } = await activeWithInvoice('be-ct06');
      sim.chargeQueue.push('REFUSED');
      const out = await engine.charge(paymentid, 'SCHEDULED');
      expect(out).toMatchObject({ result: 'REFUSED', invoiceStatus: 'FAILED', message: expect.stringMatching(/não autorizada/) });
      expect((await attempts(paymentid))[0]).toMatchObject({ result: 'REFUSED', http_status: 400, error_code: 'invalid_action', asaas_payment_id: null });
      expect(await sub(owner)).toMatchObject({ status: 'past_due' });
      expect((await sub(owner)).past_due_since).not.toBeNull();
    });

    it('card 17: token não reconhecido pelo Asaas -> recusa padrão, sem o token na remessa nem na mensagem', async () => {
      const { paymentid } = await activeWithInvoice('be-token');
      const token = randomUUID();
      // Resposta real do sandbox (15/12/2026).
      sim.failNext('POST', /\/payments$/, { status: 400, body: { errors: [{ code: 'invalid_creditCard', description: `CreditCardToken ${token} não encontrado.` }] } });
      const out = await engine.charge(paymentid, 'SCHEDULED');
      expect(out).toMatchObject({ result: 'REFUSED', message: expect.stringMatching(/^Pagamento não autorizado/) });
      const [attempt] = await attempts(paymentid);
      expect(attempt).toMatchObject({ error_code: 'invalid_creditCard', http_status: 400 });
      expect(JSON.stringify(attempt)).not.toContain(token);
      expect(JSON.stringify(attempt.response_payload)).toContain('CreditCardToken *** não encontrado.');
    });

    it('CT07: recusada no checkout -> fatura FAILED, assinatura continua trialing', async () => {
      const owner = await registerOwner('be-ct07');
      await cards.saveCard(cardInput(owner));
      const paymentid = await createInvoice(owner, { origin: 'CHECKOUT' });
      sim.chargeQueue.push('REFUSED');
      expect((await engine.charge(paymentid, 'CHECKOUT')).result).toBe('REFUSED');
      expect((await invoice(paymentid)).status).toBe('FAILED');
      expect((await sub(owner)).status).toBe('trialing');
    });

    it('CT08: nova remessa depois da recusa aprova e regulariza', async () => {
      const { owner, paymentid } = await activeWithInvoice('be-ct08');
      sim.chargeQueue.push('REFUSED');
      await engine.charge(paymentid, 'SCHEDULED');
      const out = await engine.charge(paymentid, 'CARD_UPDATE');
      expect(out).toMatchObject({ result: 'APPROVED', attemptNumber: 2 });
      expect((await attempts(paymentid)).map((a) => [a.attempt_number, a.origin, a.result])).toEqual([[1, 'SCHEDULED', 'REFUSED'], [2, 'CARD_UPDATE', 'APPROVED']]);
      expect(await sub(owner)).toMatchObject({ status: 'active', past_due_since: null });
    });

    it('CT09: timeout com cobrança efetivada -> a próxima chamada reconcilia sem cobrar de novo', async () => {
      process.env.ASAAS_CHARGE_TIMEOUT_MS = '300';
      const { owner, paymentid } = await activeWithInvoice('be-ct09');
      sim.failNext('POST', /^\/v3\/payments$/, 'hang', true); // o Asaas cobra e não responde
      expect((await engine.charge(paymentid, 'SCHEDULED')).result).toBe('TIMEOUT');
      expect((await invoice(paymentid)).status).toBe('ISSUED');

      const out = await engine.charge(paymentid, 'SCHEDULED');
      expect(out).toMatchObject({ result: 'APPROVED', attemptNumber: 1 });
      expect(sim.cardPayments()).toHaveLength(1); // uma cobrança só
      expect((await attempts(paymentid))).toHaveLength(1);
      expect((await attempts(paymentid))[0]).toMatchObject({ result: 'APPROVED', resolved_by: 'RECONCILIATION' });
      expect((await sub(owner)).status).toBe('active');
    });

    it('CT10: timeout sem cobrança -> remessa vira ERROR e uma nova remessa cobra', async () => {
      process.env.ASAAS_CHARGE_TIMEOUT_MS = '300';
      const { paymentid } = await activeWithInvoice('be-ct10');
      sim.failNext('POST', /^\/v3\/payments$/, 'hang', false); // nada foi cobrado
      await engine.charge(paymentid, 'SCHEDULED');
      const out = await engine.charge(paymentid, 'SCHEDULED');
      expect(out).toMatchObject({ result: 'APPROVED', attemptNumber: 2 });
      expect((await attempts(paymentid)).map((a) => [a.result, a.error_code, a.resolved_by])).toEqual([
        ['ERROR', 'NOT_PROCESSED', 'RECONCILIATION'], ['APPROVED', null, 'SYNC'],
      ]);
      expect(sim.cardPayments()).toHaveLength(1);
    });

    it('CT11: duas cobranças simultâneas da mesma fatura -> uma cobra, a outra CHARGE_IN_PROGRESS', async () => {
      const { paymentid } = await activeWithInvoice('be-ct11');
      fake.delayMs = 150;
      const results = await Promise.allSettled([engine.charge(paymentid, 'SCHEDULED'), engine.charge(paymentid, 'SCHEDULED')]);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'CHARGE_IN_PROGRESS' });
      expect(await attempts(paymentid)).toHaveLength(1);
      expect(sim.cardPayments()).toHaveLength(1);
    });

    it('CT12: análise de risco -> PENDING_ANALYSIS, fatura sem mudança, nova cobrança bloqueada; aprovada depois na reconciliação', async () => {
      const { owner, paymentid } = await activeWithInvoice('be-ct12');
      sim.chargeQueue.push('RISK');
      const out = await engine.charge(paymentid, 'SCHEDULED');
      expect(out).toMatchObject({ result: 'PENDING_ANALYSIS', message: expect.stringMatching(/análise/) });
      expect(await invoice(paymentid)).toMatchObject({ status: 'ISSUED', asaas_status: 'AWAITING_RISK_ANALYSIS' });
      await expect(engine.charge(paymentid, 'SCHEDULED')).rejects.toMatchObject({ code: 'CHARGE_PENDING' });
      expect(sim.cardPayments()).toHaveLength(1);

      // o Asaas aprova na análise
      sim.cardPayments()[0].status = 'CONFIRMED';
      const [a] = await attempts(paymentid);
      expect(await engine.reconcile(a.attemptid)).toBe('APPROVED');
      expect((await invoice(paymentid)).status).toBe('PAID');
      expect((await sub(owner)).status).toBe('active');
    });

    it('análise reprovada (cobrança removida no Asaas) -> REFUSED e fatura FAILED', async () => {
      const { owner, paymentid } = await activeWithInvoice('be-risk-no');
      sim.chargeQueue.push('RISK');
      await engine.charge(paymentid, 'SCHEDULED');
      sim.cardPayments()[0].deleted = true;
      const [a] = await attempts(paymentid);
      expect(await engine.reconcile(a.attemptid)).toBe('REFUSED');
      expect((await invoice(paymentid)).status).toBe('FAILED');
      expect((await sub(owner)).status).toBe('past_due');
    });

    it('CT13: falha no banco depois da aprovação -> remessa fica PROCESSING e a reconciliação registra o pagamento', async () => {
      const { owner, paymentid } = await activeWithInvoice('be-ct13');
      const original = db.transaction;
      let calls = 0;
      const spy = jest.spyOn(db, 'transaction').mockImplementation(async (fn: any) => {
        calls++;
        if (calls === 2) throw new Error('banco caiu'); // 1ª = abrir a remessa; 2ª = fechar
        return original(fn);
      });
      await expect(engine.charge(paymentid, 'SCHEDULED')).rejects.toThrow('banco caiu');
      spy.mockRestore();
      const [a] = await attempts(paymentid);
      expect(a.result).toBe('PROCESSING');
      expect((await invoice(paymentid)).status).toBe('ISSUED');

      expect(await engine.reconcile(a.attemptid)).toBe('APPROVED');
      expect((await invoice(paymentid)).status).toBe('PAID');
      expect((await sub(owner)).status).toBe('active');
      expect(sim.cardPayments()).toHaveLength(1);
    });

    it('CT14: sem cartão ativo -> NO_ACTIVE_CARD e nenhuma remessa', async () => {
      const owner = await registerOwner('be-ct14');
      const paymentid = await createInvoice(owner);
      await expect(engine.charge(paymentid, 'SCHEDULED')).rejects.toMatchObject({ httpStatus: 409, code: 'NO_ACTIVE_CARD' });
      expect(await attempts(paymentid)).toHaveLength(0);
    });

    it('erro do meio de pagamento (HTTP 500) -> remessa ERROR, fatura e assinatura sem mudança', async () => {
      const { owner, paymentid } = await activeWithInvoice('be-500');
      sim.chargeQueue.push('ERROR_500');
      const out = await engine.charge(paymentid, 'SCHEDULED');
      expect(out).toMatchObject({ result: 'ERROR', invoiceStatus: 'ISSUED' });
      expect((await attempts(paymentid))[0]).toMatchObject({ result: 'ERROR', http_status: 500, resolved_by: 'SYNC' });
      expect((await sub(owner)).status).toBe('active');
      // não bloqueia uma nova tentativa
      expect((await engine.charge(paymentid, 'SCHEDULED')).result).toBe('APPROVED');
    });

    it('fatura paga ou cancelada não é cobrada', async () => {
      const { owner, paymentid } = await activeWithInvoice('be-closed');
      await engine.charge(paymentid, 'SCHEDULED');
      await expect(engine.charge(paymentid, 'SCHEDULED')).rejects.toMatchObject({ code: 'INVOICE_NOT_OPEN' });
      const canceled = await createInvoice(owner, { status: 'CANCELED', period_start: '2027-02-12 00:00:00', period_end: '2027-03-11 23:59:59' });
      await expect(engine.charge(canceled, 'SCHEDULED')).rejects.toMatchObject({ code: 'INVOICE_NOT_OPEN' });
      expect(sim.cardPayments()).toHaveLength(1);
    });

    it('sem integração configurada -> 503 sem abrir remessa', async () => {
      const { paymentid } = await activeWithInvoice('be-noconf');
      const key = process.env.ASAAS_API_KEY;
      process.env.ASAAS_API_KEY = '';
      try {
        await expect(engine.charge(paymentid, 'SCHEDULED')).rejects.toMatchObject({ httpStatus: 503 });
      } finally {
        process.env.ASAAS_API_KEY = key;
      }
      expect(await attempts(paymentid)).toHaveLength(0);
    });

    it('a cobrança usa o prazo de 60 s (não o de 15 s das demais chamadas)', async () => {
      const { paymentid } = await activeWithInvoice('be-timeout');
      process.env.ASAAS_TIMEOUT_MS = '100';
      fake.delayMs = 300;
      expect((await engine.charge(paymentid, 'SCHEDULED')).result).toBe('APPROVED');
    });
  });

  /* ------------------------------ Transições ------------------------------ */

  describe('ativação pela fatura paga', () => {
    it('fatura de CHECKOUT = nova venda: sale_date, dia de cobrança, plano/preço, limpa cancelamento e pendências', async () => {
      const owner = await registerOwner('be-sale');
      await cards.saveCard(cardInput(owner));
      await updateSubscription(owner.barbershopid,
        `status = 'canceled', canceled_at = '2026-11-01 10:00:00', cancel_reason = 'PRICE', first_paid_at = '2026-01-10 10:00:00', sale_date = '2026-01-10 10:00:00', billing_anchor_day = 10, pending_planid = 'plan_basico', pending_cycle = 'YEARLY'`);
      invalidateSubscriptionCache(owner.barbershopid);
      const paymentid = await createInvoice(owner, { origin: 'CHECKOUT', planid: 'plan_premium', cycle: 'YEARLY', value: 1499, due_date: '2026-12-31', period_start: '2026-12-31 00:00:00', period_end: '2027-12-30 23:59:59' });
      await engine.charge(paymentid, 'CHECKOUT');
      const s = await sub(owner);
      expect(s).toMatchObject({
        status: 'active', planid: 'plan_premium', cycle: 'YEARLY', price: '1499.00', current_period_end: '2027-12-30 23:59:59',
        first_paid_at: '2026-01-10 10:00:00', // nunca muda
        billing_anchor_day: 31, cancel_at_period_end: 0, canceled_at: null, cancel_reason: null,
        pending_planid: null, pending_cycle: null,
      });
      expect(s.sale_date).not.toBe('2026-01-10 10:00:00'); // nova venda
    });

    it('1ª compra: first_paid_at e sale_date preenchidos', async () => {
      const owner = await registerOwner('be-first');
      await cards.saveCard(cardInput(owner));
      const paymentid = await createInvoice(owner, { origin: 'CHECKOUT' });
      await engine.charge(paymentid, 'CHECKOUT');
      const s = await sub(owner);
      expect(s.first_paid_at).not.toBeNull();
      expect(s.sale_date).toBe(s.first_paid_at);
      expect(s.billing_anchor_day).toBe(12);
    });

    it('renovação com o plano pendente aplica e limpa a pendência', async () => {
      const { owner, paymentid } = await activeWithInvoice('be-pending', { planid: 'plan_basico', value: 49.9 });
      await updateSubscription(owner.barbershopid, `pending_planid = 'plan_basico'`);
      await engine.charge(paymentid, 'SCHEDULED');
      expect(await sub(owner)).toMatchObject({ planid: 'plan_basico', price: '49.90', pending_planid: null });
    });

    it('cortesia nunca é alterada pela ativação', async () => {
      const { owner, paymentid } = await activeWithInvoice('be-comped-act');
      await updateSubscription(owner.barbershopid, `status = 'comped'`);
      await engine.charge(paymentid, 'SCHEDULED');
      expect((await sub(owner)).status).toBe('comped');
    });
  });
});
