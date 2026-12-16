import { randomUUID } from "crypto";
import db from "../dbConfig/db";
import { toBillingDateTime } from "../Utils/BillingDates";

/**
 * Registro das execuções das rotinas de cobrança (card 20), na tabela `billing_job_run`.
 * A execução completa (`npm run billing:job` sem rotina) conta para todas as rotinas.
 */

export type JobRunOrigin = "SCHEDULED" | "RECOVERY" | "MANUAL";
export type CompletedRun = { origin: JobRunOrigin; startedAt: string; finishedAt: string; failures: number };

const FULL_RUN = "completo";

/** Devolve o id da execução, ou null se não deu para gravar: registrar nunca impede a cobrança. */
export async function startRun(routine: string | undefined, origin: JobRunOrigin, at: Date): Promise<string | null> {
  const runid = randomUUID().slice(0, 30);
  try {
    await db.query(`INSERT INTO billing_job_run (runid, routine, origin, started_at) VALUES (?, ?, ?, ?)`, [
      runid, routine ?? FULL_RUN, origin, toBillingDateTime(at),
    ]);
    return runid;
  } catch (err: any) {
    console.error("[billing-job] início da execução não registrado:", err?.message ?? err);
    return null;
  }
}

export async function finishRun(runid: string | null, at: Date, summary: { falhas: number }): Promise<void> {
  if (!runid) return;
  try {
    await db.query(`UPDATE billing_job_run SET finished_at = ?, failures = ?, summary = ? WHERE runid = ?`, [
      toBillingDateTime(at), summary.falhas, JSON.stringify(summary), runid,
    ]);
  } catch (err: any) {
    console.error("[billing-job] fim da execução não registrado:", err?.message ?? err);
  }
}

/** Última execução concluída da rotina (com ou sem falhas). Execução interrompida não conta. */
export async function lastCompletedRun(routine: string): Promise<CompletedRun | null> {
  const rows: any = await db.query(
    `SELECT origin, started_at, finished_at, failures FROM billing_job_run
      WHERE routine IN (?, '${FULL_RUN}') AND finished_at IS NOT NULL
      ORDER BY started_at DESC, finished_at DESC LIMIT 1`,
    [routine]
  );
  const row = rows[0];
  return row ? { origin: row.origin, startedAt: row.started_at, finishedAt: row.finished_at, failures: Number(row.failures) } : null;
}

/** A rotina já foi concluída desde `since` ("YYYY-MM-DD HH:MM:SS", Brasília)? */
export async function hasCompletedSince(routine: string, since: string): Promise<boolean> {
  const last = await lastCompletedRun(routine);
  return last !== null && last.startedAt >= since;
}

/**
 * Há cobrança de renovação sem resposta, iniciada depois de `since`? Se o processo caiu com o pedido a caminho, o Asaas
 * pode ainda não mostrar a cobrança: consultar cedo demais daria "não processada", e o cliente seria cobrado de novo.
 */
export async function hasRecentUnansweredCharge(since: string): Promise<boolean> {
  const rows: any = await db.query(
    `SELECT 1 FROM billing_attempt a JOIN subscription_payment p ON p.paymentid = a.paymentid
      WHERE p.origin = 'RENEWAL' AND a.result IN ('PROCESSING', 'TIMEOUT') AND a.requested_at > ? LIMIT 1`,
    [since]
  );
  return rows.length > 0;
}
