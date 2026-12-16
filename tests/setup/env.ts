import { getTestDbNames } from './testDb';

// Roda em cada arquivo de teste antes dos imports: a API passa a usar o banco de teste.
const { source, test } = getTestDbNames();
process.env.SOURCE_DB_NAME = source;
process.env.DB_NAME = test;
process.env.TRIAL_DAYS = '14';
// Muitos cenários enviam vários cartões seguidos: o limite real (2 por dia, 1 h entre eles) tem testes próprios.
process.env.BILLING_MAX_CARD_SUBMISSIONS_PER_DAY = '5';
process.env.BILLING_CARD_MIN_INTERVAL_MINUTES = '0';

// A suíte faz centenas de logins e cadastros do mesmo IP: o limite de tentativas tem testes próprios.
process.env.RATE_LIMIT_LOGIN_MAX = '0';
process.env.RATE_LIMIT_REGISTER_MAX = '0';
process.env.RATE_LIMIT_BOOKING_MAX = '0';

// Os testes nunca chamam o Asaas real: por padrão a URL aponta para uma porta fechada.
// Os testes do gateway sobem um servidor falso e trocam essas variáveis.
process.env.ASAAS_API_URL = 'http://127.0.0.1:9/v3';
process.env.ASAAS_API_KEY = 'chave_de_teste_nao_real';
delete process.env.ASAAS_TIMEOUT_MS;
