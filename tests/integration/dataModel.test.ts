import db from '../../src/dbConfig/db';
import { closeDb, registerOwner } from '../helpers/api';

/** Card 01: estrutura de assinatura e db.transaction(). */
describe('modelo de dados e transação', () => {
  afterAll(closeDb);

  it('seed: 3 planos ativos na ordem', async () => {
    const rows: any = await db.query(`SELECT planid FROM plan WHERE active = 1 ORDER BY sort_order`);
    expect(rows.map((r: any) => r.planid)).toEqual(['plan_basico', 'plan_pro', 'plan_premium']);
  });

  it('CT02: segunda assinatura para a mesma barbearia viola uq_subscription_barbershop', async () => {
    const owner = await registerOwner('dm-dup');
    await expect(
      db.query(`INSERT INTO subscription (subscriptionid, barbershopid, planid, status) VALUES ('dm-dup-2', ?, 'plan_basico', 'trialing')`, [owner.barbershopid])
    ).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
  });

  it('CT03: transação grava tudo no sucesso', async () => {
    await db.transaction(async (tx) => {
      await tx.query(`INSERT INTO billing_event (eventid, asaas_event_id, event, payload) VALUES ('dm-ev1', 'dm-a1', 'TEST', '{}')`);
      await tx.query(`INSERT INTO billing_event (eventid, asaas_event_id, event, payload) VALUES ('dm-ev2', 'dm-a2', 'TEST', '{}')`);
    });
    const rows: any = await db.query(`SELECT COUNT(*) AS c FROM billing_event WHERE eventid IN ('dm-ev1', 'dm-ev2')`);
    expect(Number(rows[0].c)).toBe(2);
  });

  it('CT04: transação desfaz tudo e repassa o erro', async () => {
    await expect(
      db.transaction(async (tx) => {
        await tx.query(`INSERT INTO billing_event (eventid, asaas_event_id, event, payload) VALUES ('dm-ev3', 'dm-a3', 'TEST', '{}')`);
        throw new Error('falha simulada');
      })
    ).rejects.toThrow('falha simulada');
    const rows: any = await db.query(`SELECT COUNT(*) AS c FROM billing_event WHERE eventid = 'dm-ev3'`);
    expect(Number(rows[0].c)).toBe(0);
  });

  it('card 06: DATETIME à meia-noite volta com a hora (formato sempre "YYYY-MM-DD HH:MM:SS")', async () => {
    const owner = await registerOwner('dm-midnight');
    await db.query(`UPDATE subscription SET current_period_end = '2027-01-12 00:00:00', sale_date = '2027-01-12 10:00:00' WHERE barbershopid = ?`, [owner.barbershopid]);
    const [row]: any = await db.query(`SELECT current_period_end, sale_date, DATE(sale_date) AS only_date FROM subscription WHERE barbershopid = ?`, [owner.barbershopid]);
    expect(row.current_period_end).toBe('2027-01-12 00:00:00');
    expect(row.sale_date).toBe('2027-01-12 10:00:00');
    expect(row.only_date).toBe('2027-01-12'); // DATE continua só com a data
    await db.transaction(async (tx) => {
      const [inTx]: any = await tx.query(`SELECT current_period_end FROM subscription WHERE barbershopid = ?`, [owner.barbershopid]);
      expect(inTx.current_period_end).toBe('2027-01-12 00:00:00');
    });
  });

  it('barbershop aceita cpf_cnpj nulo', async () => {
    const owner = await registerOwner('dm-cpf');
    const rows: any = await db.query(`SELECT cpf_cnpj FROM barbershop WHERE barbershopid = ?`, [owner.barbershopid]);
    expect(rows[0].cpf_cnpj).toBeNull();
  });
});
