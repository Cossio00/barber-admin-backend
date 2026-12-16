import dotenv from "dotenv";
dotenv.config();

import db from "../dbConfig/db";
import { ROUTINES, RoutineName, runBillingJob } from "./BillingJob";

/**
 * `npm run billing:job`: roda todas as etapas uma vez e encerra (também serve para agendador externo).
 * Uma rotina só: `npm run billing:job -- faturamento` ou `npm run billing:job -- cobranca`.
 */
async function main() {
  let code = 0;
  const routine = process.argv[2] as RoutineName | undefined;
  if (routine && !Object.keys(ROUTINES).includes(routine)) {
    console.error(`[billing-job] rotina desconhecida "${routine}". Use: ${Object.keys(ROUTINES).join(" ou ")}`);
    await db.close();
    process.exit(1);
  }
  try {
    const result = await runBillingJob({ routine });
    if (!result.ran) code = 0; // outra execução em andamento: nada a fazer
    else if (result.summary.falhas > 0) code = 1;
  } catch (err: any) {
    console.error("[billing-job] falhou:", err?.message ?? err);
    code = 1;
  } finally {
    await db.close();
  }
  process.exit(code);
}

main();
