import db from '../../src/dbConfig/db';
import { AsaasGateway } from '../../src/Integration/Asaas';
import { runBillingJob } from '../../src/Jobs/BillingJob';
import { lastDueAt } from '../../src/Jobs/schedule';
import { recoverMissedRoutines, startMissedRoutineRecovery } from '../../src/Jobs/scheduler';
import { billingHealth } from '../../src/Service/JobHealthService';
import { CardService } from '../../src/Service/CardService';
import { addDaysToDate, billingDate } from '../../src/Utils/BillingDates';
import { api, closeDb, Owner, registerOwner, updateSubscription } from '../helpers/api';
import { APPROVED_CARD, AsaasSimulator } from '../helpers/asaasSimulator';
import { FakeAsaas } from '../helpers/fakeAsaas';

/** Card 20: registro das execuções, recuperação da rotina perdida e rota do monitor. */
describe('rotina perdida e alerta', () => {
  const fake = new FakeAsaas();
  const sim = new AsaasSimulator(fake);
  const CPF = '52998224725';
  /** Amanhã (Brasília), para o relógio simulado nunca esbarrar em execuções reais. */
  const DAY = addDaysToDate(billingDate(), 1);
  const at = (hhmm: string, day = DAY) => new Date(`${day}T${hhmm}:00-03:00`);
  const runs = async () => (await db.query(`SELECT * FROM billing_job_run ORDER BY started_at, finished_at, routine DESC`)) as any[];
  const summaryOf = async () => (await runs()).map((r) => `${r.routine} ${r.origin} ${r.started_at.slice(11, 16)}`);
  const recover = (hhmm: string, day = DAY) => recoverMissedRoutines({ now: at(hhmm, day) });
  const insertRun = (routine: string, startedAt: string, finished: boolean, failures = 0) =>
    db.query(`INSERT INTO billing_job_run (runid, routine, origin, started_at, finished_at, failures) VALUES (LEFT(UUID(), 30), ?, 'SCHEDULED', ?, ?, ?)`,
      [routine, startedAt, finished ? startedAt : null, finished ? failures : null]);

  /** Assinatura ativa, com cartão, vencendo em DAY. */
  async function dueOwner(tag: string): Promise<Owner> {
    const owner = await registerOwner(tag);
    await new CardService(new AsaasGateway()).saveCard({
      barbershopid: owner.barbershopid, userid: owner.userid, cpfCnpj: CPF,
      card: { holderName: 'JOAO', number: APPROVED_CARD, expiryMonth: '12', expiryYear: '2030', ccv: '123' },
      holder: { name: 'João', email: 'joao@email.com', cpfCnpj: CPF, postalCode: '01310100', addressNumber: '1', phone: '11987654321' },
      remoteIp: '187.10.10.10',
    });
    await updateSubscription(owner.barbershopid,
      `status = 'active', planid = 'plan_pro', cycle = 'MONTHLY', price = 89.90, sale_date = '2026-11-01 10:00:00', first_paid_at = '2026-11-01 10:00:00',
       current_period_end = '${addDaysToDate(DAY, -1)} 23:59:59', billing_anchor_day = ${Number(DAY.slice(8))}`);
    return owner;
  }
  const renewals = async (owner: Owner) => (await db.query(
    `SELECT p.status, (SELECT COUNT(*) FROM billing_attempt a WHERE a.paymentid = p.paymentid) AS attempts
       FROM subscription_payment p JOIN subscription s ON s.subscriptionid = p.subscriptionid
      WHERE s.barbershopid = ? AND p.origin = 'RENEWAL'`, [owner.barbershopid])) as any[];

  beforeAll(async () => {
    process.env.ASAAS_API_URL = await fake.start();
  });
  beforeEach(async () => {
    sim.reset();
    process.env.ASAAS_API_KEY = 'chave_de_teste';
    for (const name of ['BILLING_INVOICE_JOB_CRON', 'BILLING_CHARGE_JOB_CRON', 'BILLING_JOB_ENABLED', 'MONITOR_TOKEN', 'BILLING_RETRY_SCHEDULE']) delete process.env[name];
    for (const m of ['warn', 'info', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
    await db.query(`DELETE FROM billing_job_run`);
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await fake.stop();
    await closeDb();
  });

  describe('registro', () => {
    it('grava rotina, origem, início, fim, falhas e resumo', async () => {
      await runBillingJob({ routine: 'faturamento', origin: 'SCHEDULED', now: at('00:30') });
      const [run] = await runs();
      expect(run).toMatchObject({ routine: 'faturamento', origin: 'SCHEDULED', started_at: `${DAY} 00:30:00`, failures: 0 });
      expect(run.finished_at >= run.started_at).toBe(true);
      expect(run.summary).toMatchObject({ faturas: expect.any(Number), falhas: 0 });
    });

    it('sem rotina informada: completo e MANUAL', async () => {
      await runBillingJob({ now: at('10:00') });
      expect(await summaryOf()).toEqual(['completo MANUAL 10:00']);
    });

    it('falha ao gravar o registro não impede a cobrança', async () => {
      const owner = await dueOwner('rec-norec');
      const query = db.query;
      jest.spyOn(db, 'query').mockImplementation(async (sql, params) => {
        if (/^(INSERT INTO|UPDATE) billing_job_run/.test(sql)) throw new Error('tabela ausente');
        return query(sql, params);
      });
      expect(await runBillingJob({ now: at('03:00') })).toMatchObject({ ran: true, summary: { falhas: 0 } });
      expect(await renewals(owner)).toMatchObject([{ status: 'PAID', attempts: 1 }]);
    });
  });

  describe('recuperação', () => {
    it('CT01/CT04: fora do ar de madrugada e de volta às 09:00 -> fatura e cobra no mesmo dia, nessa ordem', async () => {
      const owner = await dueOwner('rec-ct01');
      await recover('09:00');
      expect((await runs()).map((r) => [r.routine, r.origin]).sort()).toEqual([['cobranca', 'RECOVERY'], ['faturamento', 'RECOVERY']]);
      expect(await renewals(owner)).toMatchObject([{ status: 'PAID', attempts: 1 }]); // só é cobrada se faturou antes
    });

    it('CT02: depois da execução normal, reiniciar não roda nada', async () => {
      const owner = await dueOwner('rec-ct02');
      sim.chargeQueue.push('REFUSED');
      await runBillingJob({ routine: 'faturamento', origin: 'SCHEDULED', now: at('00:30') });
      await runBillingJob({ routine: 'cobranca', origin: 'SCHEDULED', now: at('03:00') });
      await recover('09:00');
      await recover('10:15');
      expect(await runs()).toHaveLength(2);
      expect(await renewals(owner)).toMatchObject([{ status: 'FAILED', attempts: 1 }]);
    });

    it('CT03: duas instâncias subindo juntas -> cada rotina roda uma vez', async () => {
      const owner = await dueOwner('rec-ct03');
      await Promise.all([recover('09:00'), recover('09:00')]);
      await recover('09:00');
      expect((await runs()).map((r) => r.routine).sort()).toEqual(['cobranca', 'faturamento']);
      expect(await renewals(owner)).toMatchObject([{ status: 'PAID', attempts: 1 }]);
    });

    it('outra instância terminou enquanto esta esperava a trava -> não roda de novo', async () => {
      await insertRun('cobranca', `${DAY} 03:00:00`, true);
      expect(await runBillingJob({ routine: 'cobranca', now: at('03:05'), unlessCompletedSince: `${DAY} 03:00:00` }))
        .toEqual({ ran: false, reason: 'ALREADY_RAN' });
    });

    it('CT05: BILLING_JOB_ENABLED=false -> nada roda na subida', async () => {
      process.env.BILLING_JOB_ENABLED = 'false';
      expect(startMissedRoutineRecovery()).toBeNull();
      await new Promise((r) => setTimeout(r, 200));
      expect(await runs()).toHaveLength(0);
    });

    it('antes do horário não adianta a rotina: 00:10 nada; 02:00 só o faturamento', async () => {
      await recover('00:10');
      expect(await runs()).toHaveLength(0);
      await recover('02:00');
      expect(await summaryOf()).toEqual(['faturamento RECOVERY 02:00']);
    });

    it('execução de ontem ou manual antes do horário não conta para hoje', async () => {
      await insertRun('cobranca', `${addDaysToDate(DAY, -1)} 03:00:00`, true);
      await insertRun('cobranca', `${DAY} 02:50:00`, true);
      await insertRun('faturamento', `${DAY} 00:30:00`, true);
      await recover('09:00');
      expect((await summaryOf()).slice(-1)).toEqual(['cobranca RECOVERY 09:00']);
    });

    it('execução completa (manual) depois do horário conta para as duas', async () => {
      await runBillingJob({ now: at('08:00') });
      await recover('09:00');
      expect(await summaryOf()).toEqual(['completo MANUAL 08:00']);
    });

    it('execução interrompida no meio é refeita', async () => {
      await insertRun('faturamento', `${DAY} 00:30:00`, true);
      await insertRun('cobranca', `${DAY} 03:00:00`, false);
      await recover('09:00');
      expect((await summaryOf()).slice(-1)).toEqual(['cobranca RECOVERY 09:00']);
    });

    it('concluída com falhas não é refeita (fica para o alerta)', async () => {
      await insertRun('faturamento', `${DAY} 00:30:00`, true, 1);
      await insertRun('cobranca', `${DAY} 03:00:00`, true, 2);
      await recover('09:00');
      expect(await runs()).toHaveLength(2);
    });

    it('faturamento refeito depois da cobrança do dia -> cobra as faturas novas no mesmo dia', async () => {
      const owner = await dueOwner('rec-late-inv');
      await insertRun('cobranca', `${DAY} 03:00:00`, true);
      await recover('09:00');
      expect(await renewals(owner)).toMatchObject([{ status: 'PAID', attempts: 1 }]);
    });

    it('faturamento refeito, mas cobrança adiada -> a verificação seguinte ainda cobra', async () => {
      const owner = await dueOwner('rec-late-inv2');
      await insertRun('cobranca', `${DAY} 03:00:00`, true);
      await runBillingJob({ routine: 'faturamento', origin: 'RECOVERY', now: at('09:00') });
      await recover('10:15');
      await recover('11:15');
      expect((await runs()).filter((r) => r.routine === 'cobranca')).toHaveLength(2);
      expect(await renewals(owner)).toMatchObject([{ status: 'PAID', attempts: 1 }]);
    });

    it('processo caiu com a cobrança a caminho -> espera 10 min antes de consultar e cobrar, sem cobrar em dobro', async () => {
      const owner = await dueOwner('rec-transit');
      await runBillingJob({ routine: 'faturamento', origin: 'SCHEDULED', now: at('00:30') });
      await insertRun('cobranca', `${DAY} 03:00:00`, false);
      const [{ paymentid, cardid }] = (await db.query(
        `SELECT p.paymentid, c.cardid FROM subscription_payment p JOIN subscription s ON s.subscriptionid = p.subscriptionid
           JOIN payment_card c ON c.barbershopid = s.barbershopid WHERE s.barbershopid = ?`, [owner.barbershopid])) as any[];
      await db.query(
        `INSERT INTO billing_attempt (attemptid, paymentid, attempt_number, origin, cardid, value, result, request_payload, requested_at)
         VALUES (LEFT(UUID(), 30), ?, 1, 'SCHEDULED', ?, 89.90, 'PROCESSING', '{}', ?)`, [paymentid, cardid, `${DAY} 03:00:05`]);

      await recover('03:01');
      expect(await renewals(owner)).toMatchObject([{ status: 'ISSUED', attempts: 1 }]);
      expect((await runs()).filter((r) => r.routine === 'cobranca')).toHaveLength(1);

      await recover('03:15'); // já dá para confiar na resposta do Asaas: não processada -> cobra
      expect(await renewals(owner)).toMatchObject([{ status: 'PAID', attempts: 2 }]);
    });

    it('com outra execução em andamento, não roda; a verificação seguinte recupera', async () => {
      let release!: () => void;
      const holding = db.withLock('billing_job', 0, () => new Promise<void>((r) => { release = r; }));
      await new Promise((r) => setTimeout(r, 50));
      await recover('09:00');
      release();
      await holding;
      expect(await runs()).toHaveLength(0);
      await recover('10:15');
      expect(await runs()).toHaveLength(2);
    });

    it('trava ocupada só no faturamento: não segue para a cobrança, que sairia sem as faturas do dia', async () => {
      const lock = jest.spyOn(db, 'withLock').mockResolvedValueOnce({ acquired: false });
      await recover('09:00');
      expect(lock).toHaveBeenCalledTimes(1);
      expect(await runs()).toHaveLength(0);
    });

    it('banco fora: não lança, não cobra sem faturar, e a verificação seguinte recupera', async () => {
      const lock = jest.spyOn(db, 'withLock').mockRejectedValue(new Error('banco fora'));
      await recover('09:00');
      expect(lock).toHaveBeenCalledTimes(1); // parou no faturamento
      lock.mockRestore();
      await recover('10:15');
      expect(await runs()).toHaveLength(2);
    });

    it('segue o cron do .env', async () => {
      process.env.BILLING_INVOICE_JOB_CRON = '0 10 * * *';
      process.env.BILLING_CHARGE_JOB_CRON = '0 11 * * *';
      await recover('09:00');
      expect(await runs()).toHaveLength(0);
      await recover('10:15');
      expect(await summaryOf()).toEqual(['faturamento RECOVERY 10:15']);
    });
  });

  it('lastDueAt: horário de Brasília, limites inclusos, dia da semana e segundos', () => {
    const iso = (expr: string, until: string, from: string) => lastDueAt(expr, new Date(until), new Date(from))?.toISOString() ?? null;
    expect(iso('0 3 * * *', '2026-12-15T06:00:00Z', '2026-12-14T06:00:00Z')).toBe('2026-12-15T06:00:00.000Z');
    expect(iso('0 3 * * *', '2026-12-15T05:59:59Z', '2026-12-14T06:00:00Z')).toBe('2026-12-14T06:00:00.000Z');
    expect(iso('0 3 * * *', '2026-12-15T05:59:59Z', '2026-12-14T06:01:00Z')).toBeNull();
    expect(iso('0 3 * * 1', '2026-12-16T12:00:00Z', '2026-12-14T00:00:00Z')).toBe('2026-12-14T06:00:00.000Z'); // segunda
    expect(iso('30 0 3 * * *', '2026-12-15T06:00:29Z', '2026-12-15T00:00:00Z')).toBeNull();
    expect(iso('30 0 3 * * *', '2026-12-15T06:00:30Z', '2026-12-15T00:00:00Z')).toBe('2026-12-15T06:00:30.000Z');
  });

  describe('GET /health/billing', () => {
    const TOKEN = 'token-do-monitor-com-mais-de-32-caracteres';
    const status = async (hhmm: string) => Object.fromEntries((await billingHealth(at(hhmm))).routines.map((r) => [r.routine, r.status]));

    it('situação por rotina: em dia, atrasada só depois de 1 hora, com falhas e interrompida', async () => {
      await insertRun('faturamento', `${DAY} 00:30:00`, true);
      await insertRun('cobranca', `${addDaysToDate(DAY, -1)} 03:00:00`, true);
      expect(await status('03:59')).toEqual({ faturamento: 'OK', cobranca: 'OK' });
      expect(await status('04:00')).toEqual({ faturamento: 'OK', cobranca: 'LATE' });
      await insertRun('cobranca', `${DAY} 03:00:00`, false);
      expect(await status('06:00')).toEqual({ faturamento: 'OK', cobranca: 'LATE' });
      await insertRun('cobranca', `${DAY} 05:00:00`, true, 2);
      expect(await status('06:00')).toEqual({ faturamento: 'OK', cobranca: 'FAILED' });
      await insertRun('completo', `${DAY} 05:30:00`, true, 0); // refeita à mão
      expect(await status('06:00')).toEqual({ faturamento: 'OK', cobranca: 'OK' });
    });

    it('nunca rodou -> atrasada', async () => {
      expect(await status('06:00')).toEqual({ faturamento: 'LATE', cobranca: 'LATE' });
    });

    it('401 sem MONITOR_TOKEN definido, sem header e com token errado', async () => {
      expect((await api().get('/health/billing').set('x-monitor-token', 'qualquer')).status).toBe(401);
      process.env.MONITOR_TOKEN = TOKEN;
      expect((await api().get('/health/billing')).status).toBe(401);
      expect((await api().get('/health/billing').set('x-monitor-token', TOKEN.slice(0, -1))).status).toBe(401);
      expect((await api().get(`/health/billing?x-monitor-token=${TOKEN}`)).status).toBe(401);
    });

    it('200 em dia; 503 com falhas, atrasada ou banco fora', async () => {
      process.env.MONITOR_TOKEN = TOKEN;
      const get = () => api().get('/health/billing').set('x-monitor-token', TOKEN);
      await runBillingJob(); // relógio real
      const ok = await get();
      expect(ok.status).toBe(200);
      expect(Object.keys(ok.body.data.routines[0]).sort()).toEqual(['failures', 'last_run_at', 'routine', 'status']);

      await db.query(`UPDATE billing_job_run SET failures = 1`);
      expect(await get()).toMatchObject({ status: 503, body: { error: 'BILLING_JOB_UNHEALTHY' } });
      await db.query(`DELETE FROM billing_job_run`);
      expect((await get()).status).toBe(503);

      jest.spyOn(db, 'query').mockRejectedValue(new Error('banco fora'));
      const down = await get();
      expect(down).toMatchObject({ status: 503, body: { error: 'HEALTH_CHECK_FAILED' } });
      expect(JSON.stringify(down.body)).not.toContain('banco fora');
    });
  });
});
