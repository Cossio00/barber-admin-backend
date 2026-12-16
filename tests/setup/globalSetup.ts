import { createConnection } from 'mysql2/promise';
import { getTestDbNames } from './testDb';
import { PLAN_SEED } from './seed';

/**
 * Recria o banco de teste com a mesma estrutura do banco local (tabelas, índices e FKs),
 * sem copiar dados. Assim nenhum dump .sql precisa ficar no repositório.
 */
export default async function globalSetup(): Promise<void> {
  const { source, test } = getTestDbNames();

  const conn = await createConnection({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || '',
    password: process.env.DB_PASSWORD || '',
    ssl: { rejectUnauthorized: false },
  });

  try {
    await conn.query(`CREATE DATABASE IF NOT EXISTS \`${test}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
    await conn.query(`USE \`${test}\``);
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');

    const [existing]: any = await conn.query(
      `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ?`,
      [test]
    );
    for (const { name } of existing) {
      await conn.query(`DROP TABLE IF EXISTS \`${test}\`.\`${name}\``);
    }

    const [tables]: any = await conn.query(
      `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ? AND table_type = 'BASE TABLE'`,
      [source]
    );
    if (tables.length === 0) {
      throw new Error(`O banco "${source}" não tem tabelas para copiar a estrutura.`);
    }
    for (const { name } of tables) {
      const [rows]: any = await conn.query(`SHOW CREATE TABLE \`${source}\`.\`${name}\``);
      const ddl = String(rows[0]['Create Table']).replace(/ AUTO_INCREMENT=\d+/, '');
      await conn.query(ddl);
    }

    for (const p of PLAN_SEED) {
      await conn.query(
        `INSERT INTO plan (planid, name, description, max_barbers, price_monthly, price_yearly, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [p.planid, p.name, p.description, p.max_barbers, p.price_monthly, p.price_yearly, p.sort_order]
      );
    }

    await conn.query('SET FOREIGN_KEY_CHECKS = 1');
  } finally {
    await conn.end();
  }
}
