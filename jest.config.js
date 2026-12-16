/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/tests'],
  transform: {
    '^.+\\.ts$': ['ts-jest', { tsconfig: '<rootDir>/tests/tsconfig.json' }],
  },
  // Cria o banco de teste (estrutura copiada do banco local) uma vez por execução.
  globalSetup: '<rootDir>/tests/setup/globalSetup.ts',
  // Aponta a API para o banco de teste antes de qualquer módulo abrir conexão.
  setupFiles: ['<rootDir>/tests/setup/env.ts'],
  testTimeout: 30000,
};
