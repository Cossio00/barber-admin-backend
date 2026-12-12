import { getTestDbNames } from './testDb';

// Roda em cada arquivo de teste antes dos imports: a API passa a usar o banco de teste.
const { source, test } = getTestDbNames();
process.env.SOURCE_DB_NAME = source;
process.env.DB_NAME = test;
process.env.TRIAL_DAYS = '14';
