import request from 'supertest';
import app from '../../src/app';
import db from '../../src/dbConfig/db';
import { invalidateSubscriptionCache } from '../../src/Service/SubscriptionService';
import { addDaysToDate, billingDate } from '../../src/Utils/BillingDates';

export const api = () => request(app);
export const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
export const PASSWORD = 'Senha123!';

let seq = 0;
const next = () => `${process.pid}${Date.now() % 100000}${seq++}`;

/** E-mail único por execução. */
export const uniqueEmail = (tag: string) => `teste+${tag}-${next()}@example.com`;

/** Celular válido (DDD 11, começa com 9) e único por execução. */
export function uniquePhone(): string {
  const digits = (Date.now() * 100 + seq++).toString().slice(-8);
  return `119${digits}`;
}

export const today = () => billingDate();
export const daysFromToday = (n: number) => addDaysToDate(billingDate(), n);

export function previousMonth(): string {
  const now = new Date();
  const prev = new Date(now.getFullYear(), now.getMonth() - 1, 15);
  return `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, '0')}`;
}

export type Owner = { token: string; userid: string; barbershopid: string; slug: string; email: string };

/** Cadastra uma barbearia nova e faz login do dono. */
export async function registerOwner(tag: string): Promise<Owner> {
  const email = uniqueEmail(tag);
  const reg = await api().post('/register').send({
    username: `Dono ${tag}`, email, password: PASSWORD, phone: uniquePhone(), barbershopname: `Barbearia ${tag}`,
  });
  if (reg.status !== 201) throw new Error(`register falhou: ${reg.status} ${JSON.stringify(reg.body)}`);
  const lg = await login(email);
  return {
    token: lg.body.data.token,
    userid: reg.body.data.user.userid,
    barbershopid: reg.body.data.barbershop.barbershopid,
    slug: lg.body.data.user.barbershopslug,
    email,
  };
}

export const login = (email: string, password = PASSWORD) => api().post('/login').send({ email, password });

/** Altera a assinatura direto no banco e invalida o cache, como farão webhook/job. */
export async function updateSubscription(barbershopid: string, setSql: string): Promise<void> {
  await db.query(`UPDATE subscription SET ${setSql} WHERE barbershopid = ?`, [barbershopid]);
  invalidateSubscriptionCache(barbershopid);
}

/** Jornada de segunda a domingo, 08:00–20:00, com almoço. */
export const FULL_WEEK = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
  weekday, active: true, starttime: '08:00', endtime: '20:00', breaks: [{ start: '12:00', end: '13:00', label: 'Almoço' }],
}));

export const closeDb = () => db.close();
