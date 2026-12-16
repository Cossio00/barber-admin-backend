import { lastDueAt, routineCron, SCHEDULED_ROUTINES } from "../Jobs/schedule";
import { lastCompletedRun } from "./JobRunService";
import { toBillingDateTime } from "../Utils/BillingDates";

/** Situação das rotinas de cobrança para o monitor externo (card 20). Não traz dado de barbearia. */
export type RoutineHealth = {
  routine: string;
  /** LATE: não rodou no último horário (já com a tolerância). FAILED: a última execução teve falhas. */
  status: "OK" | "LATE" | "FAILED";
  last_run_at: string | null;
  failures: number | null;
};

/** Folga depois do horário: a cobrança pode esperar até 30 min pelo faturamento. */
const TOLERANCE_MS = 60 * 60_000;
const LOOKBACK_MS = 48 * 3600_000;

export async function billingHealth(now: Date = new Date()): Promise<{ healthy: boolean; routines: RoutineHealth[] }> {
  const limit = new Date(now.getTime() - TOLERANCE_MS);
  const routines: RoutineHealth[] = [];
  for (const scheduled of SCHEDULED_ROUTINES) {
    const due = lastDueAt(routineCron(scheduled), limit, new Date(limit.getTime() - LOOKBACK_MS));
    const last = await lastCompletedRun(scheduled.routine);
    const late = due !== null && (last === null || last.startedAt < toBillingDateTime(due));
    routines.push({
      routine: scheduled.routine,
      status: late ? "LATE" : last && last.failures > 0 ? "FAILED" : "OK",
      last_run_at: last?.startedAt ?? null,
      failures: last?.failures ?? null,
    });
  }
  return { healthy: routines.every((r) => r.status === "OK"), routines };
}
