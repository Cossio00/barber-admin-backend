import { FakeAsaas, RecordedRequest, Reply } from './fakeAsaas';

/**
 * Simulador com estado do Asaas (customers, subscriptions, payments, notifications) sobre o FakeAsaas.
 * Permite injetar falhas e atrasos por rota para testar timeouts e compensações.
 */
type Customer = { id: string; name: string; email?: string; cpfCnpj: string; mobilePhone?: string; phone?: string; externalReference: string; deleted: boolean };
type Subscription = { id: string; customer: string; value: number; cycle: string; nextDueDate: string; billingType: string; description: string; externalReference: string; status: string; deleted: boolean };
type Payment = { id: string; customer: string; subscription: string; value: number; status: string; billingType: string; dueDate: string; invoiceUrl: string; externalReference: null; deleted: boolean; paymentDate: null; confirmedDate: null; netValue: null };
type Override = { match: (r: RecordedRequest) => boolean; reply: Reply; afterApply?: boolean; once: boolean };

export class AsaasSimulator {
  customers = new Map<string, Customer>();
  subscriptions = new Map<string, Subscription>();
  payments = new Map<string, Payment>();
  notificationBatches: any[] = [];
  /** Se falso, a assinatura nasce sem cobrança (simula geração assíncrona). */
  generatePayments = true;
  private seq = 0;
  private overrides: Override[] = [];

  constructor(readonly fake: FakeAsaas) {
    fake.reply((req) => this.handle(req));
  }

  reset(): void {
    this.customers.clear();
    this.subscriptions.clear();
    this.payments.clear();
    this.notificationBatches = [];
    this.overrides = [];
    this.generatePayments = true;
    this.fake.delayMs = 0;
    this.fake.reset();
    this.fake.reply((req) => this.handle(req));
  }

  /** Responde `reply` na próxima requisição que casar (afterApply: aplica o efeito e depois responde). */
  failNext(method: string, path: RegExp, reply: Reply, afterApply = false): void {
    this.overrides.push({ match: (r) => r.method === method && path.test(r.url), reply, afterApply, once: true });
  }

  requestsTo(method: string, path: RegExp): RecordedRequest[] {
    return this.fake.requests.filter((r) => r.method === method && path.test(r.url));
  }

  activeSubscriptions(): Subscription[] {
    return [...this.subscriptions.values()].filter((s) => !s.deleted);
  }

  addPaymentFor(subscriptionId: string, status: string): Payment {
    const sub = this.subscriptions.get(subscriptionId)!;
    const p = this.newPayment(sub);
    p.status = status;
    return p;
  }

  private id(prefix: string): string {
    return `${prefix}_sim${++this.seq}`;
  }

  private newPayment(sub: Subscription): Payment {
    const p: Payment = {
      id: this.id('pay'), customer: sub.customer, subscription: sub.id, value: sub.value, status: 'PENDING', billingType: 'CREDIT_CARD',
      dueDate: sub.nextDueDate, invoiceUrl: `https://sandbox.asaas.com/i/${this.seq}`, externalReference: null, deleted: false,
      paymentDate: null, confirmedDate: null, netValue: null,
    };
    this.payments.set(p.id, p);
    return p;
  }

  private list<T>(data: T[]) {
    return { object: 'list', hasMore: false, totalCount: data.length, limit: 100, offset: 0, data };
  }

  private handle(req: RecordedRequest): Reply | Promise<Reply> {
    const idx = this.overrides.findIndex((o) => o.match(req));
    if (idx >= 0) {
      const o = this.overrides[idx];
      if (o.once) this.overrides.splice(idx, 1);
      if (o.afterApply) this.apply(req);
      return o.reply;
    }
    return this.apply(req);
  }

  private apply(req: RecordedRequest): Reply {
    const [path, query = ''] = req.url.replace(/^\/v3/, '').split('?');
    const params = new URLSearchParams(query);
    const seg = path.split('/').filter(Boolean);

    // customers
    if (req.method === 'POST' && path === '/customers') {
      const c: Customer = { id: this.id('cus'), deleted: false, ...req.body };
      this.customers.set(c.id, c);
      return { status: 200, body: c };
    }
    if (req.method === 'GET' && path === '/customers') {
      const ref = params.get('externalReference');
      return { status: 200, body: this.list([...this.customers.values()].filter((c) => !ref || c.externalReference === ref)) };
    }
    if (seg[0] === 'customers' && seg[2] === 'notifications' && req.method === 'GET') {
      return { status: 200, body: this.list([{ id: `not_${seg[1]}_1`, customer: seg[1], event: 'PAYMENT_CREATED', enabled: true, smsEnabledForCustomer: true }]) };
    }
    if (seg[0] === 'customers' && seg.length === 2) {
      const c = this.customers.get(seg[1]);
      if (!c) return { status: 404, body: { errors: [{ code: 'not_found', description: 'Cliente não encontrado' }] } };
      if (req.method === 'PUT') Object.assign(c, req.body);
      if (req.method === 'DELETE') c.deleted = true;
      return { status: 200, body: req.method === 'DELETE' ? { id: c.id, deleted: true } : c };
    }
    if (req.method === 'PUT' && path === '/notifications/batch') {
      this.notificationBatches.push(req.body);
      return { status: 200, body: this.list([]) };
    }

    // subscriptions
    if (req.method === 'POST' && path === '/subscriptions') {
      const s: Subscription = { id: this.id('sub'), status: 'ACTIVE', deleted: false, ...req.body };
      this.subscriptions.set(s.id, s);
      if (this.generatePayments) this.newPayment(s);
      return { status: 200, body: s };
    }
    if (req.method === 'GET' && path === '/subscriptions') {
      const ref = params.get('externalReference');
      return { status: 200, body: this.list([...this.subscriptions.values()].filter((s) => !ref || s.externalReference === ref)) };
    }
    if (seg[0] === 'subscriptions' && seg[2] === 'payments') {
      const s = this.subscriptions.get(seg[1]);
      if (!s) return { status: 404, body: { errors: [{ code: 'not_found', description: 'Assinatura não encontrada' }] } };
      return { status: 200, body: this.list([...this.payments.values()].filter((p) => p.subscription === s.id && !p.deleted)) };
    }
    if (seg[0] === 'subscriptions' && seg.length === 2) {
      const s = this.subscriptions.get(seg[1]);
      if (!s || (s.deleted && req.method === 'DELETE')) return { status: 404, body: { errors: [{ code: 'not_found', description: 'Assinatura não encontrada' }] } };
      if (req.method === 'PUT') Object.assign(s, req.body);
      if (req.method === 'DELETE') {
        s.deleted = true;
        for (const p of this.payments.values()) if (p.subscription === s.id && p.status === 'PENDING') p.deleted = true;
        return { status: 200, body: { id: s.id, deleted: true } };
      }
      return { status: 200, body: s };
    }

    return { status: 404, body: { errors: [{ code: 'not_found', description: `Rota não simulada: ${req.method} ${req.url}` }] } };
  }
}
