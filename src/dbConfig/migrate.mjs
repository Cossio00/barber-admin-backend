// scripts/migrate.mjs
// Runner de migrations: aplica, em ordem, os arquivos migrations/NNNN_nome.sql
// que ainda não foram aplicados e registra cada um na tabela schema_migrations.
//
// Uso:
//   node scripts/migrate.mjs                 -> aplica as pendentes ("up")
//   node scripts/migrate.mjs status          -> mostra aplicadas/pendentes
//   node scripts/migrate.mjs baseline 0001   -> marca migrations <= 0001 como
//                                               aplicadas SEM executá-las
//                                               (para banco que já está no estado delas)
//
// Variáveis de ambiente: DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME
// e DB_SSL=true (obrigatório para TiDB Cloud). Ajuste os nomes se o seu .env usar outros.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';

try {
  await import('dotenv/config'); // opcional: carrega o .env em desenvolvimento
} catch {
  /* dotenv não instalado: segue com as variáveis do ambiente */
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '../../database/migrations');

const required = ['DB_HOST', 'DB_USER', 'DB_NAME'];
const missing = required.filter((key) => !process.env[key]);
if (missing.length > 0) {
  console.error(`Variáveis de ambiente ausentes: ${missing.join(', ')}`);
  process.exit(1);
}

const config = {
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  multipleStatements: true,
  ssl:
    process.env.DB_SSL === 'true'
      ? { minVersion: 'TLSv1.2', rejectUnauthorized: true }
      : undefined,
};

/* Normaliza quebras de linha (Windows x Linux) para o checksum não variar */
const checksum = (sql) =>
  crypto.createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');

function loadMigrations() {
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((file) => /^\d{4}_.+\.sql$/.test(file))
    .sort();

  const migrations = files.map((file) => ({
    file,
    version: file.slice(0, 4),
    name: file.slice(5, -4),
    sql: fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'),
  }));

  const seen = new Set();
  for (const m of migrations) {
    if (seen.has(m.version)) {
      throw new Error(`Versão duplicada: mais de um arquivo começa com ${m.version}`);
    }
    seen.add(m.version);
  }

  return migrations;
}

const [command = 'up', argument] = process.argv.slice(2);

console.log(`Banco: ${config.user}@${config.host}:${config.port}/${config.database}`);

const conn = await mysql.createConnection(config);

try {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    VARCHAR(10)  NOT NULL,
      name       VARCHAR(200) NOT NULL,
      checksum   CHAR(64)     NOT NULL,
      applied_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (version)
    )
  `);

  const [rows] = await conn.query('SELECT version, checksum FROM schema_migrations');
  const applied = new Map(rows.map((row) => [row.version, row.checksum]));
  const migrations = loadMigrations();

  /* ---------------- status ---------------- */
  if (command === 'status') {
    for (const m of migrations) {
      console.log(`${applied.has(m.version) ? '[aplicada] ' : '[pendente] '} ${m.file}`);
    }
    process.exit(0);
  }

  /* ---------------- baseline ---------------- */
  if (command === 'baseline') {
    if (!/^\d{4}$/.test(argument || '')) {
      throw new Error('Informe a versão: node scripts/migrate.mjs baseline 0001');
    }

    for (const m of migrations.filter((item) => item.version <= argument)) {
      if (applied.has(m.version)) continue;

      await conn.query(
        'INSERT INTO schema_migrations (version, name, checksum) VALUES (?, ?, ?)',
        [m.version, m.name, checksum(m.sql)]
      );
      console.log(`Marcada como aplicada (sem executar): ${m.file}`);
    }
    process.exit(0);
  }

  /* ---------------- up ---------------- */
  if (command !== 'up') {
    throw new Error(`Comando desconhecido: ${command}`);
  }

  // 1) migrations já aplicadas não podem ter sido editadas
  for (const m of migrations) {
    if (applied.has(m.version) && applied.get(m.version) !== checksum(m.sql)) {
      throw new Error(
        `${m.file} foi alterada depois de aplicada. Não edite migrations antigas: crie uma nova.`
      );
    }
  }

  const pending = migrations.filter((m) => !applied.has(m.version));

  // 2) não aceita migration "no meio do histórico"
  const maxApplied = [...applied.keys()].sort().at(-1) ?? '0000';
  const outOfOrder = pending.filter((m) => m.version < maxApplied);
  if (outOfOrder.length > 0) {
    throw new Error(
      `Migrations pendentes com versão menor que a última aplicada (${maxApplied}): ` +
        outOfOrder.map((m) => m.file).join(', ')
    );
  }

  if (pending.length === 0) {
    console.log('Banco já está atualizado.');
    process.exit(0);
  }

  // 3) aplica uma por uma; para na primeira que falhar
  for (const m of pending) {
    console.log(`Aplicando ${m.file}...`);

    await conn.query(m.sql);
    await conn.query(
      'INSERT INTO schema_migrations (version, name, checksum) VALUES (?, ?, ?)',
      [m.version, m.name, checksum(m.sql)]
    );

    console.log(`  ok`);
  }

  console.log(`${pending.length} migration(s) aplicada(s).`);
} catch (err) {
  console.error('\nFalha na migration:', err.message);
  process.exitCode = 1;
} finally {
  await conn.end();
}