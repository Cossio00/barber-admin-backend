import dotenv from "dotenv";
dotenv.config();

import db from "../dbConfig/db";
import { runBillingJob } from "./BillingJob";

/** `npm run billing:job`: roda o agendador de cobranças uma vez e encerra (também serve para agendador externo). */
async function main() {
  let code = 0;
  try {
    const result = await runBillingJob();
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
