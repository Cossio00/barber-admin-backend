import db from '../../src/dbConfig/db';
import { invalidateSubscriptionCache } from '../../src/Service/SubscriptionService';
import {
  api, auth, closeDb, daysFromToday, FULL_WEEK, login, Owner, PASSWORD, previousMonth,
  registerOwner, uniqueEmail, uniquePhone, updateSubscription,
} from '../helpers/api';

/** Card 03: modo somente leitura (guard) e página pública. */
describe('subscriptionGuard e página pública', () => {
  let owner: Owner;
  let barberToken: string;
  let barberId: string;
  let categoryId: number;
  let serviceId: string;
  const tomorrow = daysFromToday(1);
  const expiredTrial = `status = 'trialing', trial_ends_at = CONCAT(DATE_SUB(CURDATE(), INTERVAL 1 DAY), ' 23:59:59')`;
  const countServices = async () => Number(((await db.query(`SELECT COUNT(*) AS c FROM service WHERE barbershopid = ?`, [owner.barbershopid])) as any)[0].c);

  beforeAll(async () => {
    owner = await registerOwner('g');
    // CT01: trial válido grava normalmente
    const cat = await api().post('/category').set(auth(owner.token)).send({ categorydescription: 'Corte', categoryvalue: 50 });
    expect(cat.status).toBe(201);
    categoryId = cat.body.data.categoryId;
    expect((await api().put('/schedule/weekly').set(auth(owner.token)).send({ days: FULL_WEEK })).status).toBe(200);

    const av = await api().get(`/public/${owner.slug}/availability`).query({ date: tomorrow, barberId: owner.userid, categoryId });
    const appt = await api().post(`/public/${owner.slug}/appointments`).send({
      name: 'Cliente Agendado', phone: uniquePhone(), barberId: owner.userid, categoryId, date: tomorrow, time: av.body.data.availableTimes[0],
    });
    expect(appt.status).toBe(201);
    serviceId = ((await db.query(`SELECT serviceid FROM service WHERE barbershopid = ?`, [owner.barbershopid])) as any)[0].serviceid;

    const barberEmail = uniqueEmail('g-barber');
    const nb = await api().post('/barber').set(auth(owner.token)).send({ username: 'Barbeiro', email: barberEmail, password: PASSWORD, phone: uniquePhone() });
    expect(nb.status).toBe(201);
    barberId = nb.body.data?.userid ?? ((await db.query(`SELECT userid FROM users WHERE email = ?`, [barberEmail])) as any)[0].userid;
    barberToken = (await login(barberEmail)).body.data.token;
  });

  afterAll(closeDb);

  describe('trial vencido', () => {
    beforeAll(() => updateSubscription(owner.barbershopid, expiredTrial));

    it('CT02: leitura passa', async () => {
      expect((await api().get('/category').set(auth(owner.token))).status).toBe(200);
    });

    it('CT03: escrita recebe 402 no formato do contrato, sem a palavra "token"', async () => {
      const res = await api().post('/category').set(auth(owner.token)).send({ categorydescription: 'X', categoryvalue: 1 });
      expect(res.status).toBe(402);
      expect(res.body).toEqual({
        success: false,
        message: 'Assinatura inativa. O sistema está em modo somente leitura até a regularização.',
        error: 'SUBSCRIPTION_INACTIVE',
        status: 'trialing',
      });
      expect(res.body.message).not.toMatch(/token/i);
    });

    it('agenda do dia (GET /service-agenda?date=) continua visível', async () => {
      const res = await api().get('/service-agenda').query({ date: tomorrow }).set(auth(owner.token));
      expect(res.status).toBe(200);
      expect(res.body.services).toHaveLength(1);
    });
  });

  describe('suspensa', () => {
    beforeAll(() => updateSubscription(owner.barbershopid, `status = 'suspended'`));

    it('CT04: vê o expediente do dia', async () => {
      const res = await api().get('/schedule/day').query({ date: tomorrow }).set(auth(owner.token));
      expect(res.status).toBe(200);
      expect(res.body.data.working).toBe(true);
    });

    it.each([
      ['PUT', '/schedule/weekly', { days: FULL_WEEK }],
      ['POST', '/client', { clientname: 'Bloqueado', clientphone: '11999990000' }],
      ['DELETE', '/category/__CAT__', undefined],
      ['PUT', '/service/__SVC__', { servicedate: '2030-01-01 10:00:00' }],
      ['PATCH', '/barber/__BARBER__/deactivate', undefined],
      ['POST', '/schedule/exceptions', { exceptiontype: 'folga', startdate: '2030-01-01' }],
    ])('CT05: %s %s -> 402', async (method, path, body) => {
      const url = path.replace('__CAT__', String(categoryId)).replace('__SVC__', serviceId).replace('__BARBER__', barberId);
      const req = (api() as any)[method.toLowerCase()](url).set(auth(owner.token));
      const res = await (body ? req.send(body) : req);
      expect(res.status).toBe(402);
      expect(res.body.status).toBe('suspended');
    });

    it('exceção de negócio: concluir agendamento existente (PUT /service-status) é permitido', async () => {
      const res = await api().put(`/service-status/${serviceId}`).set(auth(owner.token)).send({ servicestatus: 'concluido' });
      expect(res.status).toBe(200);
    });

    it('exceção de negócio: fechar o mês (POST /closure) é permitido', async () => {
      const res = await api().post('/closure').set(auth(owner.token)).send({ closuremonthyear: previousMonth() });
      expect(res.status).toBe(201);
    });

    it('CT08: /subscription e /plans funcionam em somente leitura', async () => {
      const sub = await api().get('/subscription').set(auth(owner.token));
      expect(sub.status).toBe(200);
      expect(sub.body.data.access).toBe('read_only');
      expect((await api().get('/plans').set(auth(owner.token))).status).toBe(200);
    });

    it('CT09: barbeiro segue a mesma regra', async () => {
      expect((await api().get('/schedule/day').query({ date: tomorrow }).set(auth(barberToken))).status).toBe(200);
      expect((await api().post('/category').set(auth(barberToken)).send({ categorydescription: 'Y', categoryvalue: 1 })).status).toBe(402);
    });

    it('CT10: página pública fica indisponível, sem barbeiros, serviços ou horários', async () => {
      const shop = await api().get(`/public/${owner.slug}`);
      expect(shop.status).toBe(200);
      expect(shop.body.data).toMatchObject({ available: false, barbers: [] });
      expect(shop.body.data.barbershop.barbershopname).toBe('Barbearia g');

      const barber = await api().get(`/public/${owner.slug}/barbers/${owner.userid}`);
      expect(barber.body.data).toMatchObject({ available: false, categories: [], workingWeekdays: [] });

      const av = await api().get(`/public/${owner.slug}/availability`).query({ date: tomorrow, barberId: owner.userid, categoryId });
      expect(av.body.data).toMatchObject({ available: false, availableTimes: [] });
    });

    it('CT11: agendamento público recebe 403 e nada é gravado', async () => {
      const before = await countServices();
      const res = await api().post(`/public/${owner.slug}/appointments`).send({
        name: 'Cliente Bloqueado', phone: uniquePhone(), barberId: owner.userid, categoryId, date: tomorrow, time: '15:00',
      });
      expect(res.status).toBe(403);
      expect(res.body.message).toBe('Agendamento online indisponível para esta barbearia');
      expect(await countServices()).toBe(before);
    });

    it('RF08: agendamentos existentes continuam lá', async () => {
      expect(await countServices()).toBe(1);
    });
  });

  it('CT06: past_due (carência) grava normalmente', async () => {
    await updateSubscription(owner.barbershopid, `status = 'past_due'`);
    const res = await api().post('/client').set(auth(owner.token)).send({ clientname: 'Cliente Carência', clientphone: uniquePhone() });
    expect(res.status).toBe(201);
  });

  it('CT07: comped (cortesia) grava normalmente', async () => {
    await updateSubscription(owner.barbershopid, `status = 'comped'`);
    const res = await api().post('/category').set(auth(owner.token)).send({ categorydescription: 'Cortesia', categoryvalue: 1 });
    expect(res.status).toBe(201);
  });

  it('CT12: sem invalidar vale o cache; depois de invalidar, a mudança vale na hora', async () => {
    await updateSubscription(owner.barbershopid, `status = 'active'`);
    const write = () => api().post('/category').set(auth(owner.token)).send({ categorydescription: 'Cache', categoryvalue: 1 });
    expect((await write()).status).toBe(201);
    await db.query(`UPDATE subscription SET status = 'suspended' WHERE barbershopid = ?`, [owner.barbershopid]);
    expect((await write()).status).toBe(201);
    invalidateSubscriptionCache(owner.barbershopid);
    expect((await write()).status).toBe(402);
  });

  it('RF10: barbearia sem assinatura recebe o trial antes da checagem', async () => {
    await db.query(`DELETE FROM subscription WHERE barbershopid = ?`, [owner.barbershopid]);
    invalidateSubscriptionCache(owner.barbershopid);
    const res = await api().post('/category').set(auth(owner.token)).send({ categorydescription: 'Legado', categoryvalue: 1 });
    expect(res.status).toBe(201);
    const rows: any = await db.query(`SELECT status FROM subscription WHERE barbershopid = ?`, [owner.barbershopid]);
    expect(rows[0].status).toBe('trialing');
  });
});
