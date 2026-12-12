import { createPool } from "mysql2/promise";
import config from "./configDB";

/**
 * Com `dateStrings: true`, o protocolo binário do mysql2 (usado pelo `execute`) devolve uma coluna
 * DATETIME/TIMESTAMP sem a hora quando ela é exatamente 00:00:00 ("2026-12-26" em vez de
 * "2026-12-26 00:00:00"). Como as datas são comparadas como texto, o formato precisa ser sempre o mesmo.
 */
function normalizeDateTime(field: { type: string }, next: () => unknown) {
  const value = next();
  if ((field.type === "DATETIME" || field.type === "TIMESTAMP") && typeof value === "string" && value.length === 10) {
    return `${value} 00:00:00`;
  }
  return value;
}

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
  typeCast: normalizeDateTime as any,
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

/**
 * Executa `fn` segurando uma trava nomeada do MySQL (GET_LOCK), para impedir que duas requisições
 * façam a mesma operação ao mesmo tempo (ex.: dois checkouts da mesma barbearia).
 * Retorna `{ acquired: false }` sem executar `fn` se a trava não sair em `timeoutSeconds`.
 * A trava pertence à conexão: ela é liberada no fim, mesmo se `fn` falhar.
 */
async function withLock<T>(
  name: string,
  timeoutSeconds: number,
  fn: () => Promise<T>
): Promise<{ acquired: true; result: T } | { acquired: false }> {
  const conn = await pool.getConnection();
  try {
    const [rows]: any = await conn.query('SELECT GET_LOCK(?, ?) AS acquired', [name, timeoutSeconds]);
    if (Number(rows[0]?.acquired) !== 1) return { acquired: false };
    try {
      return { acquired: true, result: await fn() };
    } finally {
      await conn.query('SELECT RELEASE_LOCK(?)', [name]);
    }
  } finally {
    conn.release();
  }
}

/** Fecha o pool de conexões (usado ao encerrar os testes). */
async function close(): Promise<void> {
  await pool.end();
}

export default { query, transaction, withLock, close };