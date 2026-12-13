import db from '../../src/dbConfig/db';
import {
  api, auth, closeDb, daysFromToday, FULL_WEEK, login, Owner, PASSWORD, previousMonth,
  registerOwner, uniqueEmail, uniquePhone,
} from '../helpers/api';

/**
 * Regressão de todas as rotas com acesso completo (dono, barbeiro, público e auth).
 * Os testes rodam em sequência e compartilham o estado criado pelos anteriores.
 */
describe('regressão completa (acesso full)', () => {
  let owner: Owner;
  let categoryId: number;
  let clientId: string;
  let serviceId: string;
  let closureId: string;
  let barberId: string;
  let barberToken: string;
  let barberCategoryId: number;
  const tomorrow = daysFromToday(1);
  const in10 = daysFromToday(10);

  afterAll(closeDb);

  describe('auth', () => {
    it('cadastro com e-mail inválido -> 400', async () => {
      const res = await api().post('/register').send({ username: 'x', email: 'invalido', password: '1', barbershopname: 'x' });
      expect(res.status).toBe(400);
    });

    it('cadastro e login', async () => {
      owner = await registerOwner('reg');
      expect(owner.token).toBeTruthy();
    });

    it('e-mail duplicado -> 409', async () => {
      const res = await api().post('/register').send({ username: 'Dono', email: owner.email, password: PASSWORD, barbershopname: 'Outra' });
      expect(res.status).toBe(409);
    });

    it('senha errada -> 401; sem token -> 401; token inválido -> 403', async () => {
      expect((await login(owner.email, 'errada')).status).toBe(401);
      expect((await api().get('/category')).status).toBe(401);
      expect((await api().get('/category').set(auth('abc'))).status).toBe(403);
    });
  });

  describe('jornada e exceções', () => {
    it('PUT e GET /schedule/weekly', async () => {
      expect((await api().put('/schedule/weekly').set(auth(owner.token)).send({ days: FULL_WEEK })).status).toBe(200);
      const res = await api().get('/schedule/weekly').set(auth(owner.token));
      expect(res.status).toBe(200);
      expect(res.body.data.days).toHaveLength(7);
    });

    it('cria, lista, aplica e remove uma folga', async () => {
      const created = await api().post('/schedule/exceptions').set(auth(owner.token)).send({ exceptiontype: 'folga', startdate: in10, reason: 'Teste' });
      expect(created.status).toBe(201);
      const list = await api().get('/schedule/exceptions').set(auth(owner.token));
      expect(list.body.data.exceptions).toHaveLength(1);
      const day = await api().get('/schedule/day').query({ date: in10 }).set(auth(owner.token));
      expect(day.body.data.working).toBe(false);
      expect((await api().delete(`/schedule/exceptions/${created.body.data.exceptionId}`).set(auth(owner.token))).status).toBe(200);
      const normal = await api().get('/schedule/day').query({ date: tomorrow }).set(auth(owner.token));
      expect(normal.body.data.working).toBe(true);
    });
  });

  describe('categorias', () => {
    it('cria, edita, exclui e lista', async () => {
      const created = await api().post('/category').set(auth(owner.token)).send({ categorydescription: 'Corte', categoryvalue: 50 });
      expect(created.status).toBe(201);
      categoryId = created.body.data.categoryId;
      expect((await api().put(`/category/${categoryId}`).set(auth(owner.token)).send({ categorydescription: 'Corte 2', categoryvalue: 60 })).status).toBe(200);
      const extra = await api().post('/category').set(auth(owner.token)).send({ categorydescription: 'Apagar', categoryvalue: 1 });
      expect((await api().delete(`/category/${extra.body.data.categoryId}`).set(auth(owner.token))).status).toBe(200);
      const list = await api().get('/category').set(auth(owner.token));
      expect(list.status).toBe(200);
      expect(list.body.categories).toHaveLength(1);
    });
  });

  describe('clientes', () => {
    it('cria, valida telefone, lista e exclui', async () => {
      const phone = uniquePhone();
      expect((await api().post('/client').set(auth(owner.token)).send({ clientname: 'Cliente 1', clientphone: phone, clientemail: 'cliente1@example.com' })).status).toBe(201);
      const second = uniquePhone();
      expect((await api().post('/client').set(auth(owner.token)).send({ clientname: 'Cliente 2', clientphone: second })).status).toBe(201);
      expect((await api().post('/client').set(auth(owner.token)).send({ clientname: 'Ruim', clientphone: '123' })).status).toBe(400);
      expect((await api().get('/client').set(auth(owner.token))).status).toBe(200);
      const rows: any = await db.query(`SELECT clientid, clientphone FROM client WHERE clientphone IN (?, ?)`, [phone, second]);
      clientId = rows.find((r: any) => r.clientphone === phone).clientid;
      const toDelete = rows.find((r: any) => r.clientphone === second).clientid;
      expect((await api().delete(`/client/${toDelete}`).set(auth(owner.token))).status).toBe(200);
    });
  });

  describe('serviços e agenda', () => {
    it('cria, consulta, edita, conclui e exclui', async () => {
      expect((await api().post('/service').set(auth(owner.token)).send({ serviceclientid: clientId, servicedate: `${tomorrow} 09:00:00`, servicecategoryid: categoryId })).status).toBe(201);
      serviceId = ((await db.query(`SELECT serviceid FROM service WHERE barbershopid = ? ORDER BY servicedate LIMIT 1`, [owner.barbershopid])) as any)[0].serviceid;

      expect((await api().get('/service-agenda').set(auth(owner.token))).status).toBe(200);
      expect((await api().get(`/service-agenda/${serviceId}`).set(auth(owner.token))).status).toBe(200);
      const day = await api().get('/service-agenda').query({ date: tomorrow }).set(auth(owner.token));
      expect((await api().get('/service-agenda').query({ date: '2026-13-45' }).set(auth(owner.token))).body.error).toBe('INVALID_DATE');
      expect((await api().get('/service-agenda').query({ date: '2026-1-5' }).set(auth(owner.token))).status).toBe(400);
      expect((await api().get('/service-agenda').query({ date: '2026-02-30' }).set(auth(owner.token))).status).toBe(400);
      expect((await api().post('/service-agenda').set(auth(owner.token)).send({ date: tomorrow })).status).toBe(404);
      expect(day.status).toBe(200);
      expect(day.body.services).toHaveLength(1);

      expect((await api().put(`/service/${serviceId}`).set(auth(owner.token)).send({ serviceclientid: clientId, servicedate: `${tomorrow} 10:00:00`, servicecategoryid: categoryId })).status).toBe(200);
      expect((await api().put(`/service-status/${serviceId}`).set(auth(owner.token)).send({ servicestatus: 'concluido' })).status).toBe(200);

      await api().post('/service').set(auth(owner.token)).send({ serviceclientid: clientId, servicedate: `${tomorrow} 15:00:00`, servicecategoryid: categoryId });
      const extra: any = await db.query(`SELECT serviceid FROM service WHERE barbershopid = ? AND servicedate LIKE ?`, [owner.barbershopid, `${tomorrow} 15:00%`]);
      expect((await api().delete(`/service/${extra[0].serviceid}`).set(auth(owner.token))).status).toBe(200);
    });
  });

  describe('fechamento', () => {
    it('fecha o mês anterior e consulta lista, detalhes e visão geral', async () => {
      const ym = previousMonth();
      await db.query(
        `INSERT INTO service (serviceid, serviceclientid, serviceuserid, servicedate, servicecategoryid, serviceduration, servicevalue, servicestatus, barbershopid)
         VALUES ('regsvcprev', ?, ?, ?, ?, 30, 60, 'concluido', ?)`,
        [clientId, owner.userid, `${ym}-15 10:00:00`, categoryId, owner.barbershopid]
      );
      const created = await api().post('/closure').set(auth(owner.token)).send({ closuremonthyear: ym });
      expect(created.status).toBe(201);
      closureId = created.body.data.closureId;
      expect((await api().get('/closure').set(auth(owner.token))).status).toBe(200);
      expect((await api().get(`/closure-details/${closureId}`).set(auth(owner.token))).status).toBe(200);
      expect((await api().get(`/closure-overview/${closureId}`).set(auth(owner.token))).status).toBe(200);
    });
  });

  describe('barbeiros', () => {
    it('cadastra, lista e edita', async () => {
      const email = uniqueEmail('reg-barber');
      const created = await api().post('/barber').set(auth(owner.token)).send({ username: 'Barbeiro', email, password: PASSWORD, phone: uniquePhone() });
      expect(created.status).toBe(201);
      barberId = created.body.data?.userid ?? ((await db.query(`SELECT userid FROM users WHERE email = ?`, [email])) as any)[0].userid;
      expect((await api().get('/barber').set(auth(owner.token))).status).toBe(200);
      expect((await api().put(`/barber/${barberId}`).set(auth(owner.token)).send({ username: 'Barbeiro 2', email, phone: uniquePhone() })).status).toBe(200);
      barberToken = (await login(email)).body.data.token;
      expect(barberToken).toBeTruthy();
    });

    it('barbeiro configura a própria jornada e vê só os próprios serviços', async () => {
      expect((await api().put('/schedule/weekly').set(auth(barberToken)).send({ days: FULL_WEEK })).status).toBe(200);
      const cat = await api().post('/category').set(auth(barberToken)).send({ categorydescription: 'Barba', categoryvalue: 30 });
      expect(cat.status).toBe(201);
      barberCategoryId = cat.body.data.categoryId;
      const list = await api().get('/category').set(auth(barberToken));
      expect(list.body.categories).toHaveLength(1);
      expect((await api().get('/subscription').set(auth(barberToken))).body.data.active_professionals).toBe(2);
    });
  });

  describe('página pública', () => {
    it('lista barbeiros, serviços, horários e agenda; recusa horário ocupado', async () => {
      const shop = await api().get(`/public/${owner.slug}`);
      expect(shop.status).toBe(200);
      expect(shop.body.data).toMatchObject({ available: true });
      expect(shop.body.data.barbers).toHaveLength(2);

      const barber = await api().get(`/public/${owner.slug}/barbers/${barberId}`);
      expect(barber.body.data.categories).toHaveLength(1);

      const av = await api().get(`/public/${owner.slug}/availability`).query({ date: tomorrow, barberId, categoryId: barberCategoryId });
      expect(av.body.data.availableTimes.length).toBeGreaterThan(0);
      const body = { name: 'Cliente Público', phone: uniquePhone(), barberId, categoryId: barberCategoryId, date: tomorrow, time: av.body.data.availableTimes[0] };
      expect((await api().post(`/public/${owner.slug}/appointments`).send(body)).status).toBe(201);
      expect((await api().post(`/public/${owner.slug}/appointments`).send(body)).status).toBeGreaterThanOrEqual(400);
    });

    it('slug inexistente -> 404', async () => {
      expect((await api().get('/public/slug-que-nao-existe')).status).toBe(404);
    });

    it('barbeiro desativado some da página e volta ao reativar', async () => {
      expect((await api().patch(`/barber/${barberId}/deactivate`).set(auth(owner.token))).status).toBe(200);
      expect((await api().get(`/public/${owner.slug}`)).body.data.barbers).toHaveLength(1);
      expect((await api().patch(`/barber/${barberId}/reactivate`).set(auth(owner.token))).status).toBe(200);
      expect((await api().get(`/public/${owner.slug}`)).body.data.barbers).toHaveLength(2);
    });
  });
});
