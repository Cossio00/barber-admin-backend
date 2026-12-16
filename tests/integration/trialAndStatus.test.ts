import db from '../../src/dbConfig/db';
import { invalidateSubscriptionCache } from '../../src/Service/SubscriptionService';
import { computeTrialEndsAt } from '../../src/Utils/BillingDates';
import { api, auth, closeDb, login, PASSWORD, registerOwner, uniqueEmail, uniquePhone, updateSubscription } from '../helpers/api';

/** Card 02: trial no cadastro, GET /plans, GET /subscription e resumo no login. */
describe('trial e status da assinatura', () => {
  afterAll(closeDb);

  it('CT01: cadastro cria assinatura trialing no Premium com fim às 23:59:59 do 14º dia', async () => {
    const owner = await registerOwner('t-ct01');
    const rows: any = await db.query(`SELECT status, planid, cycle, price, trial_ends_at FROM subscription WHERE barbershopid = ?`, [owner.barbershopid]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'trialing', planid: 'plan_premium', cycle: 'MONTHLY', price: null, trial_ends_at: computeTrialEndsAt() });
  });

  it('CT02: falha no insert de users não deixa barbearia nem assinatura', async () => {
    const name = `Barbearia Rollback ${Date.now()}`;
    const res = await api().post('/register').send({ username: 'a'.repeat(150), email: uniqueEmail('t-ct02'), password: PASSWORD, barbershopname: name });
    expect(res.status).toBe(500);
    const rows: any = await db.query(`SELECT COUNT(*) AS c FROM barbershop WHERE barbershopname = ?`, [name]);
    expect(Number(rows[0].c)).toBe(0);
  });

  it('cadastros simultâneos com o mesmo e-mail: um 201, os outros 409, sem barbearia órfã', async () => {
    const email = uniqueEmail('t-race');
    const name = `Barbearia Corrida ${Date.now()}`;
    const body = { username: 'Corrida', email, password: PASSWORD, barbershopname: name };
    const statuses = (await Promise.all([1, 2, 3].map(() => api().post('/register').send(body)))).map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409, 409]);
    const rows: any = await db.query(`SELECT COUNT(*) AS c FROM barbershop WHERE barbershopname = ?`, [name]);
    expect(Number(rows[0].c)).toBe(1);
  });

  it('CT03: GET /plans lista os 3 planos ativos em ordem, com preços numéricos', async () => {
    const owner = await registerOwner('t-ct03');
    const res = await api().get('/plans').set(auth(owner.token));
    expect(res.status).toBe(200);
    expect(res.body.data.map((p: any) => p.planid)).toEqual(['plan_basico', 'plan_pro', 'plan_premium']);
    expect(res.body.data[1]).toMatchObject({ price_monthly: 89.9, price_yearly: 899, max_barbers: 6 });
  });

  it('CT04: barbearia recém-criada tem acesso e 14 dias de trial', async () => {
    const owner = await registerOwner('t-ct04');
    const res = await api().get('/subscription').set(auth(owner.token));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      status: 'trialing', access: 'full', hasAccess: true, days_left_in_trial: 14, active_professionals: 1,
      plan: { planid: 'plan_premium', name: 'Premium', max_barbers: null }, cycle: 'MONTHLY', price: null,
      current_period_end: null, cancel_at_period_end: false, pending_plan: null,
    });
  });

  it('card 06: GET /subscription devolve sale_date (nulo até a 1ª venda)', async () => {
    const owner = await registerOwner('t-sale');
    let res = await api().get('/subscription').set(auth(owner.token));
    expect(res.body.data).toHaveProperty('sale_date', null);
    await updateSubscription(owner.barbershopid, `sale_date = '2026-12-12 10:00:00'`);
    const { invalidateSubscriptionCache } = await import('../../src/Service/SubscriptionService');
    invalidateSubscriptionCache(owner.barbershopid);
    res = await api().get('/subscription').set(auth(owner.token));
    expect(res.body.data.sale_date).toBe('2026-12-12 10:00:00');
  });

  it('CT05: trial vencido -> read_only e 0 dias', async () => {
    const owner = await registerOwner('t-ct05');
    await updateSubscription(owner.barbershopid, `trial_ends_at = CONCAT(DATE_SUB(CURDATE(), INTERVAL 1 DAY), ' 23:59:59')`);
    const res = await api().get('/subscription').set(auth(owner.token));
    expect(res.body.data).toMatchObject({ access: 'read_only', hasAccess: false, days_left_in_trial: 0 });
  });

  it('plano pendente e status fora do trial', async () => {
    const owner = await registerOwner('t-pend');
    await updateSubscription(owner.barbershopid, `status = 'active', pending_planid = 'plan_basico', pending_cycle = 'YEARLY'`);
    const res = await api().get('/subscription').set(auth(owner.token));
    expect(res.body.data).toMatchObject({
      status: 'active', access: 'full', days_left_in_trial: null,
      pending_plan: { planid: 'plan_basico', name: 'Básico', max_barbers: 2, cycle: 'YEARLY' },
    });
  });

  it('CT06: barbearia legada recebe trial no login, e o login traz o resumo', async () => {
    const owner = await registerOwner('t-ct06');
    await db.query(`DELETE FROM subscription WHERE barbershopid = ?`, [owner.barbershopid]);
    invalidateSubscriptionCache(owner.barbershopid);
    const res = await login(owner.email);
    expect(res.status).toBe(200);
    expect(res.body.data.user.subscription).toEqual({ status: 'trialing', access: 'full', hasAccess: true, trial_ends_at: computeTrialEndsAt() });
    const rows: any = await db.query(`SELECT COUNT(*) AS c FROM subscription WHERE barbershopid = ?`, [owner.barbershopid]);
    expect(Number(rows[0].c)).toBe(1);
  });

  it('criação sob demanda concorrente gera uma única assinatura', async () => {
    const owner = await registerOwner('t-lazy');
    await db.query(`DELETE FROM subscription WHERE barbershopid = ?`, [owner.barbershopid]);
    const statuses = (await Promise.all([1, 2, 3].map(() => api().get('/subscription').set(auth(owner.token))))).map((r) => r.status);
    expect(statuses).toEqual([200, 200, 200]);
    const rows: any = await db.query(`SELECT COUNT(*) AS c FROM subscription WHERE barbershopid = ?`, [owner.barbershopid]);
    expect(Number(rows[0].c)).toBe(1);
  });

  it('o token do login não carrega dados de assinatura', async () => {
    const owner = await registerOwner('t-jwt');
    const payload = JSON.parse(Buffer.from(owner.token.split('.')[1], 'base64url').toString());
    expect(Object.keys(payload).sort()).toEqual(['barbershopid', 'barbershopname', 'barbershopslug', 'email', 'exp', 'iat', 'role', 'userId']);
  });

  it('CT07: GET /subscription sem token -> 401', async () => {
    expect((await api().get('/subscription')).status).toBe(401);
  });

  it('active_professionals conta usuários ativos, dono incluso', async () => {
    const owner = await registerOwner('t-prof');
    const barber = await api().post('/barber').set(auth(owner.token)).send({ username: 'Barbeiro', email: uniqueEmail('t-prof-b'), password: PASSWORD, phone: uniquePhone() });
    expect(barber.status).toBe(201);
    let res = await api().get('/subscription').set(auth(owner.token));
    expect(res.body.data.active_professionals).toBe(2);
    const barberId = barber.body.data?.userid ?? (await db.query(`SELECT userid FROM users WHERE barbershopid = ? AND role = 'barber'`, [owner.barbershopid]) as any)[0].userid;
    await api().patch(`/barber/${barberId}/deactivate`).set(auth(owner.token));
    res = await api().get('/subscription').set(auth(owner.token));
    expect(res.body.data.active_professionals).toBe(1);
  });
});
