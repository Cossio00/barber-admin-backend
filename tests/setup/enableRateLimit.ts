// Importar ANTES de qualquer módulo da API: os limites são lidos quando as rotas são montadas.
// Sem as variáveis valem os padrões reais (10 senhas erradas, 5 cadastros, 20 agendamentos).
for (const key of Object.keys(process.env)) if (key.startsWith('RATE_LIMIT_')) delete process.env[key];
process.env.TRUST_PROXY = '1';
export {};
