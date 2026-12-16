import http from 'http';
import { AddressInfo } from 'net';

export type RecordedRequest = { method: string; url: string; headers: http.IncomingHttpHeaders; body: any };
export type Reply = { status: number; body?: unknown } | 'hang' | 'hang-body';

/** Servidor HTTP local que imita o Asaas: grava as requisições e responde o que o teste mandar. */
export class FakeAsaas {
  requests: RecordedRequest[] = [];
  private handler: (req: RecordedRequest) => Reply | Promise<Reply> = () => ({ status: 200, body: {} });
  delayMs = 0;
  private server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', async () => {
      const recorded: RecordedRequest = { method: req.method || '', url: req.url || '', headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
      this.requests.push(recorded);
      if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
      const reply = await this.handler(recorded);
      if (reply === 'hang') return; // nunca responde (simula timeout)
      if (reply === 'hang-body') { // manda os headers e trava no meio do corpo
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"id":');
        return;
      }
      res.writeHead(reply.status, { 'Content-Type': 'application/json' });
      res.end(reply.body === undefined ? '' : JSON.stringify(reply.body));
    });
  });

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const { port } = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${port}/v3`;
  }

  reply(handler: (req: RecordedRequest) => Reply | Promise<Reply>): void {
    this.handler = handler;
  }

  reset(): void {
    this.requests = [];
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}
