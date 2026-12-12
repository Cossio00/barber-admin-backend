import dotenv from 'dotenv';

/**
 * Nomes dos bancos usados nos testes.
 * - source: banco local de desenvolvimento (DB_NAME do .env); só é LIDO, para copiar a estrutura.
 * - test: banco descartável (TEST_DB_NAME ou `${DB_NAME}_test`); é recriado a cada execução.
 */
export function getTestDbNames(): { source: string; test: string } {
  dotenv.config({ quiet: true });
  const source = process.env.SOURCE_DB_NAME || process.env.DB_NAME || 'barber_admin';
  const test = process.env.TEST_DB_NAME || `${source}_test`;

  // Proteção: nunca apontar os testes para um banco que não seja descartável.
  if (!/_test$/.test(test) || test === source) {
    throw new Error(`Banco de teste inválido: "${test}". O nome deve terminar com _test e ser diferente de "${source}".`);
  }
  return { source, test };
}
