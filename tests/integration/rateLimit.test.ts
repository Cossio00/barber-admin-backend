import '../setup/enableRateLimit';
import express from 'express';
import request from 'supertest';
import db from '../../src/dbConfig/db';
import { attemptLimit } from '../../src/Middleware/rateLimit';
import { api, auth, closeDb, daysFromToday, FULL_WEEK, PASSWORD, registerOwner, uniqueEmail, uniquePhone, Owner } from '../helpers/api';

/** Card 19: limite de tentativas por IP nas rotas sem login. */
describe('limite de tentativas', () => {
  let owner: Owner;
  let seq = 0;
  /** IP novo por cenário: a contagem é por IP e dura a execução inteira. */
  const newIp = () => `203.0.${Math.floor(++seq / 250)}.${(seq % 250) + 1}`;
  const loginFrom = (ip: string, password: string, email = owner.email) =>
    api().post('/login').set('X-Forwarded-For', ip).send({ email, password });
  const registerFrom = (ip: string, extra: Record<string, unknown> = {}) =>
    api().post('/register').set('X-Forwarded-For', ip).send({
      username: 'Dono', email: uniqueEmail('rl'), password: PASSWORD, phone: uniquePhone(), barbershopname: 'Barbearia RL', ...extra,
    });

  beforeAll(async () => { owner = await registerOwner('rl'); });
  beforeEach(() => { jest.spyOn(console, 'warn').mockImplementation(() => undefined); });
  afterEach(() => jest.restoreAllMocks());
  afterAll(closeDb);

  describe('login', () => {
    it('CT03/CT04: 10 senhas erradas bloqueiam o IP, até com a senha certa; outro IP entra', async () => {
      const ip = newIp();
      for (let i = 0; i < 10; i++) expect((await loginFrom(ip, 'errada')).status).toBe(401);

      const blocked = await loginFrom(ip, PASSWORD);
      expect(blocked.status).toBe(429);
      expect(blocked.body).toEqual({ success: false, message: 'Muitas tentativas. Tente novamente em 15 min.', error: 'TOO_MANY_ATTEMPTS' });
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(890);

      expect((await loginFrom(newIp(), PASSWORD)).status).toBe(200);
    });

    it('login certo e erro de preenchimento não contam', async () => {
      const ip = newIp();
      for (let i = 0; i < 12; i++) expect((await loginFrom(ip, PASSWORD)).status).toBe(200);
      for (let i = 0; i < 12; i++) expect((await loginFrom(ip, '')).status).toBe(400);
      expect((await loginFrom(ip, 'errada')).status).toBe(401);
    });

    it('e-mail inexistente conta, trocando de e-mail a cada tentativa', async () => {
      const ip = newIp();
      for (let i = 0; i < 10; i++) expect((await loginFrom(ip, 'x', `nao-existe-${i}@example.com`)).status).toBe(401);
      expect((await loginFrom(ip, 'x', 'outro@example.com')).status).toBe(429);
    });

    it('rajada simultânea não passa de 10 senhas testadas', async () => {
      const ip = newIp();
      const statuses = (await Promise.all(Array.from({ length: 30 }, () => loginFrom(ip, 'errada')))).map((r) => r.status);
      expect(statuses.filter((s) => s === 401)).toHaveLength(10);
      expect(statuses.filter((s) => s === 429)).toHaveLength(20);
    });

    it('X-Forwarded-For forjado pelo cliente não escapa do limite', async () => {
      const ip = newIp();
      for (let i = 0; i < 10; i++) await loginFrom(`10.9.8.${i}, ${ip}`, 'errada');
      expect((await loginFrom(`10.9.9.1, ${ip}`, 'errada')).status).toBe(429);
    });
  });

  describe('cadastro', () => {
    it('5 cadastros por hora; cadastro com erro não conta', async () => {
      const ip = newIp();
      for (let i = 0; i < 7; i++) expect((await registerFrom(ip, { email: 'invalido' })).status).toBe(400);
      for (let i = 0; i < 5; i++) expect((await registerFrom(ip)).status).toBe(201);
      const blocked = await registerFrom(ip);
      expect(blocked.status).toBe(429);
      expect(blocked.body.message).toBe('Muitas tentativas. Tente novamente em 60 min.');
    });
  });

  describe('agendamento público', () => {
    async function openShop(tag: string) {
      const shop = await registerOwner(tag);
      expect((await api().put('/schedule/weekly').set(auth(shop.token)).send({ days: FULL_WEEK })).status).toBeLessThan(300);
      await db.query(`INSERT INTO category (categorydescription, categoryvalue, categoryduration, categoryuserid, barbershopid) VALUES ('Corte', 40, 30, ?, ?)`, [shop.userid, shop.barbershopid]);
      const [category]: any = await db.query(`SELECT categoryid FROM category WHERE barbershopid = ?`, [shop.barbershopid]);
      const book = (ip: string, date: string, time: string) =>
        api().post(`/public/${shop.slug}/appointments`).set('X-Forwarded-For', ip)
          .send({ name: 'Cliente', phone: uniquePhone(), barberId: shop.userid, categoryId: category.categoryid, date, time });
      return { book };
    }
    const slots = ['08:00', '08:30', '09:00', '09:30', '10:00', '10:30', '11:00', '11:30', '13:00', '13:30'];

    it('20 por hora em cada barbearia; recusado não conta e outra barbearia não é afetada', async () => {
      const a = await openShop('rl-a');
      const b = await openShop('rl-b');
      const ip = newIp();
      const day = daysFromToday(1);
      const next = daysFromToday(2);

      for (const time of slots) expect((await a.book(ip, day, time)).status).toBe(201);
      expect((await a.book(ip, day, slots[0])).status).toBe(409); // ocupado: não conta
      for (const time of slots) expect((await a.book(ip, next, time)).status).toBe(201);

      expect((await a.book(ip, next, '14:00')).status).toBe(429);
      expect((await b.book(ip, next, '14:00')).status).toBe(201);
      expect((await a.book(newIp(), next, '14:00')).status).toBe(201);
    });
  });

  it('CT05: o webhook do Asaas nunca é limitado', async () => {
    const ip = newIp();
    const statuses = (await Promise.all(Array.from({ length: 60 }, () => api().post('/webhooks/asaas').set('X-Forwarded-For', ip).send({})))).map((r) => r.status);
    expect(new Set(statuses)).toEqual(new Set([401])); // sem token: recusado, mas não por limite
  });

  describe('prazo e proxy', () => {
    const appWith = (hops: number) => {
      const app = express();
      app.set('trust proxy', hops);
      app.post('/', attemptLimit({ name: 'teste', max: 3, windowMinutes: 15, counts: (s) => s === 401 }), (_req, res) => { res.sendStatus(401); });
      return (ip?: string) => {
        const r = request(app).post('/');
        return (ip ? r.set('X-Forwarded-For', ip) : r).then((x) => x.status);
      };
    };
    afterEach(() => { process.env.TRUST_PROXY = '1'; });

    it('o bloqueio dura 15 min a partir da última tentativa permitida, e insistir não prolonga', async () => {
      const call = appWith(1);
      const start = Date.now();
      const clock = jest.spyOn(Date, 'now');
      const at = (minutes: number) => clock.mockReturnValue(start + minutes * 60_000);

      at(0); expect(await call('203.0.113.1')).toBe(401);
      at(14); expect(await call('203.0.113.1')).toBe(401);
      expect(await call('203.0.113.1')).toBe(401); // 3ª: bloqueia até o minuto 29
      at(16); expect(await call('203.0.113.1')).toBe(429);
      at(28.9); expect(await call('203.0.113.1')).toBe(429);
      at(29.1); expect(await call('203.0.113.1')).toBe(401);
    });

    it('IPv6 da mesma sub-rede conta junto', async () => {
      const call = appWith(1);
      for (let i = 1; i <= 3; i++) expect(await call(`2001:db8:1:1::${i}`)).toBe(401);
      expect(await call('2001:db8:1:1::99')).toBe(429);
      expect(await call('2001:db8:9:1::1')).toBe(401);
    });

    it.each([undefined, 'abc'])('atrás de proxy com TRUST_PROXY=%s: não bloqueia ninguém e avisa no log', async (value) => {
      if (value === undefined) delete process.env.TRUST_PROXY;
      else process.env.TRUST_PROXY = value;
      const call = appWith(0);
      for (let i = 0; i < 6; i++) expect(await call('203.0.113.9')).toBe(401);
      // O aviso sai uma vez por processo: na primeira ocorrência.
      if (value === undefined) expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/DESLIGADO.*TRUST_PROXY/));
    });

    it('TRUST_PROXY=0: header forjado não desliga o limite', async () => {
      process.env.TRUST_PROXY = '0';
      const call = appWith(0);
      for (let i = 0; i < 3; i++) expect(await call(`1.1.1.${i}`)).toBe(401);
      expect(await call('1.1.1.9')).toBe(429);
    });

    it('max 0 desliga', async () => {
      const app = express();
      app.get('/', attemptLimit({ name: 'x', max: 0, windowMinutes: 1, counts: () => true }), (_req, res) => { res.sendStatus(200); });
      for (let i = 0; i < 5; i++) expect((await request(app).get('/')).status).toBe(200);
    });
  });
});
