/** Card 19: com DB_SSL=true, a API só conecta se o certificado do banco for válido (o do MySQL local não é). */
describe('certificado do banco', () => {
  const original = process.env.DB_SSL;
  afterEach(() => {
    if (original === undefined) delete process.env.DB_SSL;
    else process.env.DB_SSL = original;
  });

  async function connectWith(value: string | undefined) {
    if (value === undefined) delete process.env.DB_SSL;
    else process.env.DB_SSL = value;
    jest.resetModules();
    const db = require('../../src/dbConfig/db').default;
    try {
      return await db.query('SELECT 1 AS ok').catch((err: any) => err);
    } finally {
      await db.close();
    }
  }

  it('CT01: DB_SSL=true recusa o certificado não confiável', async () => {
    const err = await connectWith('true');
    expect(err).toMatchObject({ code: 'HANDSHAKE_SSL_ERROR', message: expect.stringMatching(/certificate/i) });
  });

  it.each([undefined, 'false'])('CT02: DB_SSL=%s conecta como antes', async (value) => {
    expect(await connectWith(value)).toEqual([{ ok: 1 }]);
  });
});
