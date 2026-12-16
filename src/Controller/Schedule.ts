// Controllers/scheduleController.ts
import db from '../dbConfig/db';
import ApiResponse from '../Utils/apiResponse';
import {
  getDaySchedule, getBookedIntervals, getScheduledServicesInRange,
  isValidDate, isValidTime, timeToMinutes, minutesToTime, nowInSaoPaulo,
} from '../Utils/ScheduleUtils';

const EXCEPTION_TYPES = ['horario_alterado', 'intervalo_extra', 'dia_extra', 'folga', 'periodo_fechado'];

type Target =
  | { ok: true; barberId: string }
  | { ok: false; message: string; code: string; status: number };

/**
 * Define de qual barbeiro é a requisição.
 * - sem barberId (ou o próprio): o usuário logado
 * - com barberId de outro: só owner, e o barbeiro precisa ser da mesma barbearia
 * ASSUNÇÃO: o JWT/req.user traz `role` ('owner' | 'barber').
 */
async function resolveTargetBarber(req: any): Promise<Target> {
  const me = req.user?.userId;
  const shop = req.user?.barbershopid;
  const requested = req.query?.barberId || req.body?.barberId;

  if (!requested || requested === me) return { ok: true, barberId: me };

  if (req.user?.role !== 'owner') {
    return { ok: false, message: 'Sem permissão para acessar a agenda de outro barbeiro', code: 'FORBIDDEN', status: 403 };
  }
  const rows: any = await db.query(
    `SELECT 1 FROM users WHERE userid = ? AND barbershopid = ? LIMIT 1`,
    [requested, shop]
  );
  if (rows.length === 0) {
    return { ok: false, message: 'Barbeiro não encontrado', code: 'BARBER_NOT_FOUND', status: 404 };
  }
  return { ok: true, barberId: String(requested) };
}

function dbError(res: any, err: any, message: string, code: string) {
  console.error(message, err);
  if (err?.code === 'ECONNREFUSED' || err?.code === 'ER_CON_COUNT_ERROR') {
    return ApiResponse.error(res, 'Erro de conexão com o banco de dados', 'DB_CONNECTION_ERROR', 500);
  }
  return ApiResponse.error(res, message, code, 500);
}

/* ========================================================================== */
/* JORNADA SEMANAL                                                            */
/* ========================================================================== */

async function getWeeklySchedule(req: any, res: any) {
  const barbershopid = req.user?.barbershopid;
  if (!barbershopid) return ApiResponse.error(res, 'Barbearia não identificada', 'MISSING_BARBERSHOP_ID', 401);

  try {
    const target = await resolveTargetBarber(req);
    if (!target.ok) return ApiResponse.error(res, target.message, target.code, target.status);

    const rows: any = await db.query(
      `SELECT ws.weekday, ws.active,
              TIME_FORMAT(ws.starttime, '%H:%i') AS starttime,
              TIME_FORMAT(ws.endtime, '%H:%i') AS endtime,
              TIME_FORMAT(b.breakstart, '%H:%i') AS breakstart,
              TIME_FORMAT(b.breakend, '%H:%i') AS breakend,
              b.breaklabel
         FROM work_schedule ws
         LEFT JOIN work_schedule_break b ON b.workscheduleid = ws.workscheduleid
        WHERE ws.barbershopid = ? AND ws.userid = ?
        ORDER BY ws.weekday, b.breakstart`,
      [barbershopid, target.barberId]
    );

    const byDay = new Map<number, any>();
    for (const r of rows) {
      if (!byDay.has(r.weekday)) {
        byDay.set(r.weekday, {
          weekday: r.weekday, active: !!r.active, starttime: r.starttime, endtime: r.endtime, breaks: [],
        });
      }
      if (r.breakstart) {
        byDay.get(r.weekday).breaks.push({ start: r.breakstart, end: r.breakend, label: r.breaklabel });
      }
    }

    // Sempre devolve os 7 dias
    const days = Array.from({ length: 7 }, (_, weekday) =>
      byDay.get(weekday) ?? { weekday, active: false, starttime: null, endtime: null, breaks: [] }
    );

    return ApiResponse.success(res, 'Jornada semanal carregada com sucesso', { barberId: target.barberId, days });
  } catch (err: any) {
    return dbError(res, err, 'Erro ao carregar jornada semanal', 'WEEKLY_SCHEDULE_FETCH_FAILED');
  }
}

/** body: { barberId?, days: [{ weekday, active, starttime, endtime, breaks: [{ start, end, label? }] }] } */
function validateWeeklyDays(days: any): { error: string } | { days: any[] } {
  if (!Array.isArray(days) || days.length === 0) return { error: 'Informe a lista de dias (days)' };

  const seen = new Set<number>();
  const normalized: any[] = [];

  for (const d of days) {
    const weekday = Number(d?.weekday);
    if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) return { error: 'weekday deve ser de 0 (domingo) a 6 (sábado)' };
    if (seen.has(weekday)) return { error: `Dia da semana ${weekday} repetido` };
    seen.add(weekday);

    if (!d.active) { normalized.push({ weekday, active: false, breaks: [] }); continue; }

    const starttime = String(d.starttime || '').slice(0, 5);
    const endtime = String(d.endtime || '').slice(0, 5);
    if (!isValidTime(starttime) || !isValidTime(endtime)) return { error: `Horários inválidos no dia ${weekday}` };
    const ws = timeToMinutes(starttime);
    const we = timeToMinutes(endtime);
    if (we <= ws) return { error: `Saída deve ser depois da entrada no dia ${weekday}` };

    const breaks = (Array.isArray(d.breaks) ? d.breaks : [])
      .map((b: any) => ({
        start: String(b?.start || '').slice(0, 5),
        end: String(b?.end || '').slice(0, 5),
        label: String(b?.label || 'Almoço').slice(0, 50),
      }))
      .sort((a: any, b: any) => a.start.localeCompare(b.start));

    let prevEnd = ws;
    for (const b of breaks) {
      if (!isValidTime(b.start) || !isValidTime(b.end)) return { error: `Intervalo com horário inválido no dia ${weekday}` };
      const bs = timeToMinutes(b.start);
      const be = timeToMinutes(b.end);
      if (be <= bs) return { error: `Fim do intervalo deve ser depois do início no dia ${weekday}` };
      if (bs < prevEnd || be > we) return { error: `Intervalos do dia ${weekday} devem estar dentro do expediente e não podem se sobrepor` };
      prevEnd = be;
    }

    normalized.push({ weekday, active: true, starttime, endtime, breaks });
  }
  return { days: normalized };
}

async function updateWeeklySchedule(req: any, res: any) {
  const barbershopid = req.user?.barbershopid;
  if (!barbershopid) return ApiResponse.error(res, 'Barbearia não identificada', 'MISSING_BARBERSHOP_ID', 401);

  try {
    const target = await resolveTargetBarber(req);
    if (!target.ok) return ApiResponse.error(res, target.message, target.code, target.status);

    const validated = validateWeeklyDays(req.body?.days);
    if ('error' in validated) return ApiResponse.error(res, validated.error, 'INVALID_SCHEDULE', 400);

    for (const d of validated.days) {
      if (!d.active) {
        await db.query(
          `UPDATE work_schedule SET active = 0 WHERE barbershopid = ? AND userid = ? AND weekday = ?`,
          [barbershopid, target.barberId, d.weekday]
        );
        continue;
      }

      await db.query(
        `INSERT INTO work_schedule
          (barbershopid, userid, weekday, starttime, endtime, active)
        VALUES (?, ?, ?, ?, ?, 1)
        ON DUPLICATE KEY UPDATE
          starttime = VALUES(starttime),
          endtime = VALUES(endtime),
          active = 1`,
        [barbershopid, target.barberId, d.weekday, d.starttime, d.endtime]
      );

      const row: any = await db.query(
        `SELECT workscheduleid FROM work_schedule WHERE barbershopid = ? AND userid = ? AND weekday = ?`,
        [barbershopid, target.barberId, d.weekday]
      );
      const wsId = row[0].workscheduleid;

      await db.query(`DELETE FROM work_schedule_break WHERE workscheduleid = ?`, [wsId]);
      for (const b of d.breaks) {
        await db.query(
          `INSERT INTO work_schedule_break (workscheduleid, breakstart, breakend, breaklabel) VALUES (?, ?, ?, ?)`,
          [wsId, b.start, b.end, b.label]
        );
      }
    }

    return ApiResponse.success(res, 'Jornada semanal atualizada com sucesso');
  } catch (err: any) {
    return dbError(res, err, 'Erro ao atualizar jornada semanal', 'WEEKLY_SCHEDULE_UPDATE_FAILED');
  }
}

/* ========================================================================== */
/* AGENDA EFETIVA DE UM DIA (jornada + exceções) - útil para a UI             */
/* ========================================================================== */

async function getEffectiveDay(req: any, res: any) {
  const barbershopid = req.user?.barbershopid;
  if (!barbershopid) return ApiResponse.error(res, 'Barbearia não identificada', 'MISSING_BARBERSHOP_ID', 401);

  const date = String(req.query.date || '');
  if (!isValidDate(date)) return ApiResponse.error(res, 'Data inválida', 'INVALID_DATE', 400);

  try {
    const target = await resolveTargetBarber(req);
    if (!target.ok) return ApiResponse.error(res, target.message, target.code, target.status);

    const day = await getDaySchedule(barbershopid, target.barberId, date);
    return ApiResponse.success(res, 'Agenda do dia carregada com sucesso', {
      barberId: target.barberId,
      date,
      working: day.working,
      closedReason: day.closedReason ?? null,
      note: day.note ?? null,
      source: day.source ?? null,
      adjusted: !!day.adjusted,
      start: day.start !== undefined ? minutesToTime(day.start) : null,
      end: day.end !== undefined ? minutesToTime(day.end) : null,
      breaks: day.breaks.map((b) => ({ start: minutesToTime(b.start), end: minutesToTime(b.end), label: b.label })),
    });
  } catch (err: any) {
    return dbError(res, err, 'Erro ao carregar agenda do dia', 'EFFECTIVE_DAY_FETCH_FAILED');
  }
}

/* ========================================================================== */
/* EXCEÇÕES                                                                   */
/* ========================================================================== */

async function listExceptions(req: any, res: any) {
  const barbershopid = req.user?.barbershopid;
  if (!barbershopid) return ApiResponse.error(res, 'Barbearia não identificada', 'MISSING_BARBERSHOP_ID', 401);

  try {
    const target = await resolveTargetBarber(req);
    if (!target.ok) return ApiResponse.error(res, target.message, target.code, target.status);

    const from = String(req.query.from || nowInSaoPaulo().date);
    const to = req.query.to ? String(req.query.to) : null;
    if (!isValidDate(from) || (to && !isValidDate(to))) {
      return ApiResponse.error(res, 'Período inválido', 'INVALID_DATE', 400);
    }

    const params: any[] = [barbershopid, target.barberId, from];
    let sql = `
      SELECT exceptionid, exceptiontype,
             DATE_FORMAT(startdate, '%Y-%m-%d') AS startdate,
             DATE_FORMAT(enddate, '%Y-%m-%d') AS enddate,
             TIME_FORMAT(starttime, '%H:%i') AS starttime,
             TIME_FORMAT(endtime, '%H:%i') AS endtime,
             reason
        FROM schedule_exception
       WHERE barbershopid = ? AND userid = ? AND enddate >= ?`;
    if (to) { sql += ` AND startdate <= ?`; params.push(to); }
    sql += ` ORDER BY startdate, starttime`;

    const rows: any = await db.query(sql, params);
    return ApiResponse.success(res, 'Exceções carregadas com sucesso', { barberId: target.barberId, exceptions: rows });
  } catch (err: any) {
    return dbError(res, err, 'Erro ao listar exceções', 'EXCEPTIONS_FETCH_FAILED');
  }
}

/**
 * body: { barberId?, exceptiontype, startdate, enddate?, starttime?, endtime?, reason? }
 *
 *  horario_alterado : 1 dia; starttime e/ou endtime (o ausente mantém o padrão)   -> casos 1-4
 *  intervalo_extra  : 1 dia; starttime e endtime                                  -> caso 5
 *  dia_extra        : 1 dia; starttime e endtime (dia que não é de trabalho)      -> caso 6
 *  folga            : 1 dia; sem horários                                         -> caso 7
 *  periodo_fechado  : startdate..enddate; sem horários                            -> caso 8
 */
async function createException(req: any, res: any) {
  const barbershopid = req.user?.barbershopid;
  if (!barbershopid) return ApiResponse.error(res, 'Barbearia não identificada', 'MISSING_BARBERSHOP_ID', 401);

  try {
    const target = await resolveTargetBarber(req);
    if (!target.ok) return ApiResponse.error(res, target.message, target.code, target.status);
    const userid = target.barberId;

    const type = String(req.body.exceptiontype || '');
    const startdate = String(req.body.startdate || '');
    const enddate = String(req.body.enddate || startdate);
    const starttime = req.body.starttime ? String(req.body.starttime).slice(0, 5) : null;
    const endtime = req.body.endtime ? String(req.body.endtime).slice(0, 5) : null;
    const reason = req.body.reason ? String(req.body.reason).trim().slice(0, 150) : null;

    const bad = (msg: string, code = 'INVALID_EXCEPTION') => ApiResponse.error(res, msg, code, 400);

    if (!EXCEPTION_TYPES.includes(type)) return bad('Tipo de exceção inválido');
    if (!isValidDate(startdate) || !isValidDate(enddate)) return bad('Data inválida', 'INVALID_DATE');
    if (enddate < startdate) return bad('Data final deve ser igual ou posterior à inicial');
    if (type !== 'periodo_fechado' && enddate !== startdate) return bad('Este tipo de exceção vale para um único dia');
    if ((starttime && !isValidTime(starttime)) || (endtime && !isValidTime(endtime))) return bad('Horário inválido', 'INVALID_TIME');
    if (starttime && endtime && timeToMinutes(endtime) <= timeToMinutes(starttime)) return bad('Horário final deve ser depois do inicial');

    if ((type === 'folga' || type === 'periodo_fechado') && (starttime || endtime)) return bad('Este tipo de exceção não aceita horários');
    if ((type === 'intervalo_extra' || type === 'dia_extra') && (!starttime || !endtime)) return bad('Informe horário inicial e final');
    if (type === 'horario_alterado' && !starttime && !endtime) return bad('Informe o novo horário de início e/ou de fim');

    /* ---- regras de consistência e conflito com agendamentos ---- */
    const conflict = (msg: string, code: string) => ApiResponse.error(res, msg, code, 409);
    const listConflicts = (items: { label: string }[]) => items.map((i) => i.label).join(', ');

    if (type === 'folga' || type === 'periodo_fechado') {
      const scheduled = await getScheduledServicesInRange(barbershopid, userid, startdate, enddate);
      if (scheduled.length > 0) {
        return conflict(`Há agendamentos neste período (${listConflicts(scheduled)}). Cancele ou remarque antes de fechar a agenda.`, 'SCHEDULE_CONFLICT');
      }
    } else {
      const day = await getDaySchedule(barbershopid, userid, startdate);

      if (type === 'dia_extra') {
        if (day.closedReason === 'folga' || day.closedReason === 'periodo_fechado') {
          return conflict('A agenda está fechada nesta data (folga/período fechado)', 'DAY_CLOSED');
        }
        if (day.working) {
          return conflict('O barbeiro já trabalha neste dia. Use "horario_alterado" para ajustar o horário.', 'ALREADY_WORKING_DAY');
        }
      }

      if (type === 'horario_alterado') {
        if (!day.working || day.start === undefined || day.end === undefined) {
          return conflict('O barbeiro não trabalha nesta data', 'NOT_WORKING_DAY');
        }
        if (day.adjusted) {
          return conflict('Já existe um horário alterado para esta data. Remova-o antes de criar outro.', 'ALREADY_ADJUSTED');
        }
        const newStart = starttime ? timeToMinutes(starttime) : day.start;
        const newEnd = endtime ? timeToMinutes(endtime) : day.end;
        if (newStart >= newEnd) return bad('O novo horário de início deve ser antes do fim');

        const booked = await getBookedIntervals(barbershopid, userid, startdate, true);
        const outside = booked.filter((b) => b.start < newStart || b.end > newEnd);
        if (outside.length > 0) {
          return conflict(`Há agendamentos fora do novo horário (${listConflicts(outside)}). Cancele ou remarque antes.`, 'SCHEDULE_CONFLICT');
        }
      }

      if (type === 'intervalo_extra') {
        const iStart = timeToMinutes(starttime!);
        const iEnd = timeToMinutes(endtime!);
        const booked = await getBookedIntervals(barbershopid, userid, startdate, true);
        const overlapping = booked.filter((b) => b.start < iEnd && b.end > iStart);
        if (overlapping.length > 0) {
          return conflict(`Há agendamentos neste intervalo (${listConflicts(overlapping)}). Cancele ou remarque antes.`, 'SCHEDULE_CONFLICT');
        }
      }
    }

    const result: any = await db.query(
      `INSERT INTO schedule_exception
         (barbershopid, userid, exceptiontype, startdate, enddate, starttime, endtime, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [barbershopid, userid, type, startdate, enddate, starttime, endtime, reason]
    );

    if (result.affectedRows > 0) {
      return ApiResponse.success(res, 'Exceção criada com sucesso', { exceptionId: result.insertId }, 201);
    }
    return ApiResponse.error(res, 'Não foi possível criar a exceção', 'DB_INSERT_FAILED', 500);
  } catch (err: any) {
    return dbError(res, err, 'Erro interno ao criar exceção', 'CREATE_EXCEPTION_FAILED');
  }
}

async function deleteException(req: any, res: any) {
  const barbershopid = req.user?.barbershopid;
  const me = req.user?.userId;
  if (!barbershopid) return ApiResponse.error(res, 'Barbearia não identificada', 'MISSING_BARBERSHOP_ID', 401);

  try {
    const exceptionId = Number(req.params.id);
    if (!Number.isInteger(exceptionId)) return ApiResponse.error(res, 'ID inválido', 'INVALID_ID', 400);

    const rows: any = await db.query(
      `SELECT userid FROM schedule_exception WHERE exceptionid = ? AND barbershopid = ?`,
      [exceptionId, barbershopid]
    );
    if (rows.length === 0) return ApiResponse.error(res, 'Exceção não encontrada', 'EXCEPTION_NOT_FOUND', 404);

    if (rows[0].userid !== me && req.user?.role !== 'owner') {
      return ApiResponse.error(res, 'Sem permissão para remover esta exceção', 'FORBIDDEN', 403);
    }

    const result: any = await db.query(
      `DELETE FROM schedule_exception WHERE exceptionid = ? AND barbershopid = ?`,
      [exceptionId, barbershopid]
    );
    if (result.affectedRows > 0) return ApiResponse.success(res, 'Exceção removida com sucesso');
    return ApiResponse.error(res, 'Não foi possível remover a exceção', 'DB_DELETE_FAILED', 500);
  } catch (err: any) {
    return dbError(res, err, 'Erro interno ao remover exceção', 'DELETE_EXCEPTION_FAILED');
  }
}

export {
  getWeeklySchedule, updateWeeklySchedule, getEffectiveDay,
  listExceptions, createException, deleteException,
};