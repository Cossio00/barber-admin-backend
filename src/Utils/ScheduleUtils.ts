// Utils/scheduleUtils.ts
// Motor de disponibilidade: jornada semanal + exceções + agendamentos existentes.
import db from '../dbConfig/db';

/** Passo da grade de horários (minutos). Slots = início do expediente + k * passo. */
export const SLOT_STEP_MINUTES = 30;
/** Antecedência mínima (minutos) para agendar no próprio dia. */
export const MIN_NOTICE_MINUTES = 0;
const TIMEZONE = 'America/Sao_Paulo';

export interface Interval { start: number; end: number }
export interface LabeledInterval extends Interval { label: string }
export type ClosedReason = 'folga' | 'periodo_fechado' | 'sem_expediente';

export interface DaySchedule {
  date: string;
  working: boolean;
  closedReason?: ClosedReason;
  note?: string | null;
  source?: 'rotina' | 'dia_extra';
  start?: number;          // minutos desde 00:00
  end?: number;
  adjusted?: boolean;      // houve horario_alterado
  breaks: LabeledInterval[];
}

export interface BookedInterval extends Interval { serviceid: string; label: string }

/* ----------------------------- helpers de tempo ---------------------------- */

export function isValidDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [y, m, d] = date.split('-').map(Number);
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return parsed.getUTCFullYear() === y && parsed.getUTCMonth() === m - 1 && parsed.getUTCDate() === d;
}

export function isValidTime(time: string): boolean {
  if (!/^\d{2}:\d{2}$/.test(time)) return false;
  const [h, m] = time.split(':').map(Number);
  return h <= 23 && m <= 59;
}

export function timeToMinutes(time: string): number {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + m;
}

export function minutesToTime(min: number): string {
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}

/** 0 = domingo ... 6 = sábado, sem depender do fuso do servidor. */
export function weekdayOf(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Data e hora atuais em America/Sao_Paulo (o servidor pode estar em UTC). */
export function nowInSaoPaulo(): { date: string; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date());
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
  };
}

export function subtractIntervals(base: Interval[], remove: Interval[]): Interval[] {
  let result = [...base];
  for (const r of remove) {
    const next: Interval[] = [];
    for (const b of result) {
      if (r.end <= b.start || r.start >= b.end) { next.push(b); continue; }
      if (r.start > b.start) next.push({ start: b.start, end: r.start });
      if (r.end < b.end) next.push({ start: r.end, end: b.end });
    }
    result = next;
  }
  return result;
}

/* ------------------------------ leitura do banco --------------------------- */

/**
 * Resolve a jornada efetiva de um barbeiro numa data.
 * Ordem: periodo_fechado/folga -> dia_extra ou rotina -> horario_alterado -> intervalos.
 */
export async function getDaySchedule(barbershopid: string, userid: string, date: string): Promise<DaySchedule> {
  const exceptions: any = await db.query(
    `SELECT exceptiontype,
            TIME_FORMAT(starttime, '%H:%i') AS starttime,
            TIME_FORMAT(endtime, '%H:%i') AS endtime,
            reason
       FROM schedule_exception
      WHERE barbershopid = ? AND userid = ? AND startdate <= ? AND enddate >= ?`,
    [barbershopid, userid, date, date]
  );

  // 1) fechamento
  const closing = exceptions.find((e: any) => e.exceptiontype === 'folga' || e.exceptiontype === 'periodo_fechado');
  if (closing) {
    return { date, working: false, closedReason: closing.exceptiontype, note: closing.reason, breaks: [] };
  }

  // 2) base do dia
  let start: number;
  let end: number;
  let source: 'rotina' | 'dia_extra';
  const breaks: LabeledInterval[] = [];

  const extraDay = exceptions.find((e: any) => e.exceptiontype === 'dia_extra');
  if (extraDay) {
    start = timeToMinutes(extraDay.starttime);
    end = timeToMinutes(extraDay.endtime);
    source = 'dia_extra';
  } else {
    const routine: any = await db.query(
      `SELECT workscheduleid,
              TIME_FORMAT(starttime, '%H:%i') AS starttime,
              TIME_FORMAT(endtime, '%H:%i') AS endtime
         FROM work_schedule
        WHERE barbershopid = ? AND userid = ? AND weekday = ? AND active = 1
        LIMIT 1`,
      [barbershopid, userid, weekdayOf(date)]
    );
    if (routine.length === 0) {
      return { date, working: false, closedReason: 'sem_expediente', breaks: [] };
    }
    start = timeToMinutes(routine[0].starttime);
    end = timeToMinutes(routine[0].endtime);
    source = 'rotina';

    const routineBreaks: any = await db.query(
      `SELECT TIME_FORMAT(breakstart, '%H:%i') AS breakstart,
              TIME_FORMAT(breakend, '%H:%i') AS breakend,
              breaklabel
         FROM work_schedule_break
        WHERE workscheduleid = ?
        ORDER BY breakstart`,
      [routine[0].workscheduleid]
    );
    for (const b of routineBreaks) {
      breaks.push({ start: timeToMinutes(b.breakstart), end: timeToMinutes(b.breakend), label: b.breaklabel });
    }
  }

  // 3) horário alterado (campo nulo = mantém)
  let adjusted = false;
  const altered = exceptions.find((e: any) => e.exceptiontype === 'horario_alterado');
  if (altered) {
    adjusted = true;
    if (altered.starttime) start = timeToMinutes(altered.starttime);
    if (altered.endtime) end = timeToMinutes(altered.endtime);
  }

  // 4) intervalos extras
  for (const e of exceptions.filter((x: any) => x.exceptiontype === 'intervalo_extra')) {
    breaks.push({ start: timeToMinutes(e.starttime), end: timeToMinutes(e.endtime), label: e.reason || 'Intervalo' });
  }

  if (start >= end) {
    return { date, working: false, closedReason: 'sem_expediente', adjusted, breaks: [] };
  }

  return { date, working: true, source, start, end, adjusted, breaks };
}

/** Agendamentos do barbeiro no dia, em minutos. onlyScheduled=true considera só 'agendado'. */
export async function getBookedIntervals(
  barbershopid: string, userid: string, date: string, onlyScheduled = false
): Promise<BookedInterval[]> {
  const statusFilter = onlyScheduled ? `servicestatus = 'agendado'` : `servicestatus <> 'cancelado'`;
  const rows: any = await db.query(
    `SELECT serviceid, DATE_FORMAT(servicedate, '%H:%i') AS t, serviceduration
       FROM service
      WHERE barbershopid = ? AND serviceuserid = ?
        AND servicedate >= ? AND servicedate < DATE_ADD(?, INTERVAL 1 DAY)
        AND ${statusFilter}
      ORDER BY servicedate`,
    [barbershopid, userid, date, date]
  );
  return rows.map((r: any) => {
    const start = timeToMinutes(r.t);
    return { serviceid: r.serviceid, start, end: start + Number(r.serviceduration), label: `${date.slice(8, 10)}/${date.slice(5, 7)} ${r.t}` };
  });
}

/** Agendamentos 'agendado' do barbeiro num intervalo de datas (para checar conflitos de folga/férias). */
export async function getScheduledServicesInRange(
  barbershopid: string, userid: string, from: string, to: string
): Promise<{ serviceid: string; label: string }[]> {
  const rows: any = await db.query(
    `SELECT serviceid, DATE_FORMAT(servicedate, '%d/%m %H:%i') AS label
       FROM service
      WHERE barbershopid = ? AND serviceuserid = ?
        AND servicedate >= ? AND servicedate < DATE_ADD(?, INTERVAL 1 DAY)
        AND servicestatus = 'agendado'
      ORDER BY servicedate
      LIMIT 20`,
    [barbershopid, userid, from, to]
  );
  return rows;
}

/* ------------------------------- disponibilidade --------------------------- */

export function computeSlots(day: DaySchedule, booked: Interval[], durationMinutes: number, minStart = 0): string[] {
  if (!day.working || day.start === undefined || day.end === undefined) return [];

  const free = subtractIntervals(
    subtractIntervals([{ start: day.start, end: day.end }], day.breaks),
    booked
  );

  const slots: string[] = [];
  for (const f of free) {
    // Grade ancorada no início do expediente
    let t = day.start + Math.ceil(Math.max(f.start - day.start, 0) / SLOT_STEP_MINUTES) * SLOT_STEP_MINUTES;
    for (; t + durationMinutes <= f.end; t += SLOT_STEP_MINUTES) {
      if (t >= minStart) slots.push(minutesToTime(t));
    }
  }
  return slots;
}

/** Horários livres (HH:MM) de um barbeiro numa data para um serviço de determinada duração. */
export async function getAvailableTimes(
  barbershopid: string, userid: string, date: string, durationMinutes: number
): Promise<string[]> {
  const now = nowInSaoPaulo();
  if (date < now.date) return [];

  const day = await getDaySchedule(barbershopid, userid, date);
  if (!day.working) return [];

  const booked = await getBookedIntervals(barbershopid, userid, date);
  const minStart = date === now.date ? now.minutes + MIN_NOTICE_MINUTES : 0;
  return computeSlots(day, booked, durationMinutes, minStart);
}