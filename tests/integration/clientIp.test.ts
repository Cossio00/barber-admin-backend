import express from 'express';
import request from 'supertest';
import { clientIp, trustedProxyHops } from '../../src/Utils/ClientIp';

/** Card 17: o IP enviado ao Asaas é o do cliente, e o cliente não consegue forjá-lo. */
describe('IP do cliente atrás de proxy', () => {
  const original = process.env.TRUST_PROXY;
  afterEach(() => {
    if (original === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = original;
    jest.restoreAllMocks();
  });

  const ipFor = async (hops: string | undefined, forwardedFor: string) => {
    if (hops === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = hops;
    const app = express();
    app.set('trust proxy', trustedProxyHops());
    app.get('/', (req, res) => { res.json({ ip: clientIp(req) }); });
    return (await request(app).get('/').set('X-Forwarded-For', forwardedFor)).body.ip;
  };

  it('sem TRUST_PROXY, ignora o X-Forwarded-For', async () => {
    expect(await ipFor(undefined, '203.0.113.7')).toBe('127.0.0.1');
  });

  it('com 1 proxy, usa o IP que o proxy acrescentou e ignora o que o cliente forjou', async () => {
    expect(await ipFor('1', '203.0.113.7')).toBe('203.0.113.7');
    expect(await ipFor('1', '1.2.3.4, 203.0.113.7')).toBe('203.0.113.7');
  });

  it('com 2 proxies, pula o intermediário', async () => {
    expect(await ipFor('2', '203.0.113.7, 10.0.0.5')).toBe('203.0.113.7');
  });

  it.each(['true', '-1', 'abc', '10'])('valor inválido (%s) não confia em nenhum proxy', async (value) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await ipFor(value, '203.0.113.7')).toBe('127.0.0.1');
    expect(warn).toHaveBeenCalled();
  });
});
