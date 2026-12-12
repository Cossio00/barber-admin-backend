import { createPool } from "mysql2/promise";
import config from "./configDB";

const pool = createPool({
  ...config.db,
  ssl: {
    minVersion: "TLSv1.2",
    rejectUnauthorized: false,
  },
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  dateStrings: true,
});

async function query(sql: string, params: any[] = []) {
  const [results] = await pool.execute(sql, params);
  return results;
}

/** Conexão exposta dentro de uma transação: mesma assinatura do `query` global. */
export type TransactionClient = {
  query: (sql: string, params?: any[]) => Promise<any>;
};

/**
 * Executa `fn` dentro de uma transação.
 * Faz commit se `fn` terminar sem erro e rollback se lançar qualquer exceção
 * (a exceção é relançada). A conexão é sempre devolvida ao pool.
 */
async function transaction<T>(fn: (tx: TransactionClient) => Promise<T>): Promise<T> {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const tx: TransactionClient = {
      query: async (sql: string, params: any[] = []) => {
        const [results] = await conn.execute(sql, params);
        return results;
      },
    };

    const result = await fn(tx);
    await conn.commit();
    return result;
  } catch (err) {
    try {
      await conn.rollback();
    } catch (rollbackErr) {
      console.error("Erro ao fazer rollback da transação:", rollbackErr);
    }
    throw err;
  } finally {
    conn.release();
  }
}

/** Fecha o pool de conexões (usado ao encerrar os testes). */
async function close(): Promise<void> {
  await pool.end();
}

export default { query, transaction, close };