import { randomUUID } from 'crypto';
import db from '../../src/dbConfig/db';
import { BillingAttempt } from '../../src/Model/BillingAttempt';
import { Invoice } from '../../src/Model/Invoice';
import { PaymentCard } from '../../src/Model/PaymentCard';
import { Subscription } from '../../src/Model/Subscription';
import { closeDb, Owner, registerOwner } from '../helpers/api';

/** Card 06: fatura, remessa e dados de pagamento; garantias do banco. */
describe('modelo da cobrança própria', () => {
  afterAll(closeDb);

  const id = () => randomUUID().slice(0, 30);
  const subOf = async (owner: Owner) =>
    ((await db.query(`SELECT * FROM subscription WHERE barbershopid = ?`, [owner.barbershopid])) as any)[0];

  async function insertInvoice(subscriptionid: string, fields: Record<string, unknown> = {}) {
    const row = {
      paymentid: id(), subscriptionid, origin: 'RENEWAL', planid: 'plan_pro', cycle: 'MONTHLY', value: 89.9,
      status: 'ISSUED', due_date: '2027-01-12', period_start: '2027-01-12 00:00:00', period_end: '2027-02-11 23:59:59',
      ...fields,
    };
    const cols = Object.keys(row);
    await db.query(`INSERT INTO subscription_payment (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, Object.values(row));
    return row.paymentid as string;
  }

  async function insertCard(owner: Owner, status = 'ACTIVE', fields: Record<string, unknown> = {}) {
    const row = {
      cardid: id(), barbershopid: owner.barbershopid, status, asaas_card_token: status === 'REJECTED' ? null : `tok_${id()}`,
      brand: 'MASTERCARD', last4: '8829', holder_name: 'JOAO DA SILVA', holder_full_name: 'João da Silva',
      holder_cpf_cnpj: '52998224725', holder_email: 'joao@email.com', holder_phone: '11999999999',
      holder_postal_code: '01310100', holder_address_number: '150', remote_ip: '127.0.0.1', created_by: owner.userid,
      ...fields,
    };
    const cols = Object.keys(row);
    await db.query(`INSERT INTO payment_card (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, Object.values(row));
    return row.cardid as string;
  }

  async function insertAttempt(paymentid: string, cardid: string, attempt_number: number, fields: Record<string, unknown> = {}) {
    const row = {
      attemptid: id(), paymentid, attempt_number, origin: 'SCHEDULED', cardid, value: 89.9, result: 'PROCESSING',
      request_payload: JSON.stringify({ value: 89.9 }), requested_at: '2027-01-12 08:00:00.123', ...fields,
    };
    const cols = Object.keys(row);
    await db.query(`INSERT INTO billing_attempt (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, Object.values(row));
    return row.attemptid as string;
  }

  it('CT01: só uma fatura em aberto por assinatura', async () => {
    const sub = await subOf(await registerOwner('bm-ct01'));
    await insertInvoice(sub.subscriptionid, { status: 'ISSUED' });
    await expect(insertInvoice(sub.subscriptionid, { status: 'FAILED', period_start: '2027-02-12 00:00:00' }))
      .rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
  });

  it('CT02: com a anterior cancelada, uma nova fatura em aberto é aceita; várias canceladas convivem', async () => {
    const sub = await subOf(await registerOwner('bm-ct02'));
    await insertInvoice(sub.subscriptionid, { status: 'CANCELED', cancel_reason: 'CHECKOUT_REPLACED' });
    await insertInvoice(sub.subscriptionid, { status: 'CANCELED', cancel_reason: 'ABANDONED' });
    await expect(insertInvoice(sub.subscriptionid, { status: 'ISSUED' })).resolves.toBeDefined();
  });

  it('CT03: só uma fatura paga por período; períodos diferentes podem estar pagos', async () => {
    const sub = await subOf(await registerOwner('bm-ct03'));
    await insertInvoice(sub.subscriptionid, { status: 'PAID' });
    await expect(insertInvoice(sub.subscriptionid, { status: 'PAID' })).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
    await expect(insertInvoice(sub.subscriptionid, { status: 'PAID', period_start: '2027-02-12 00:00:00' })).resolves.toBeDefined();
  });

  it('o índice de fatura aberta também barra um UPDATE que reabriria uma segunda fatura', async () => {
    const sub = await subOf(await registerOwner('bm-reopen'));
    const canceled = await insertInvoice(sub.subscriptionid, { status: 'CANCELED' });
    await insertInvoice(sub.subscriptionid, { status: 'FAILED' });
    await expect(db.query(`UPDATE subscription_payment SET status = 'ISSUED' WHERE paymentid = ?`, [canceled]))
      .rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
  });

  it('status inválido é recusado pelo banco (modo estrito)', async () => {
    const sub = await subOf(await registerOwner('bm-enum'));
    await expect(insertInvoice(sub.subscriptionid, { status: 'PENDING' })).rejects.toBeDefined();
  });

  it('CT04: só um cartão ativo por barbearia; REPLACED e REJECTED convivem', async () => {
    const owner = await registerOwner('bm-ct04');
    const first = await insertCard(owner, 'ACTIVE');
    await expect(insertCard(owner, 'ACTIVE')).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
    await insertCard(owner, 'REJECTED', { brand: null, last4: null, error_code: 'invalid_creditCard' });

    // Troca de cartão: numa transação, o anterior vira REPLACED e o novo entra ACTIVE.
    await db.transaction(async (tx) => {
      await tx.query(`UPDATE payment_card SET status = 'REPLACED', replaced_at = NOW() WHERE cardid = ?`, [first]);
      await tx.query(
        `INSERT INTO payment_card (cardid, barbershopid, status, asaas_card_token, remote_ip, created_by) VALUES (?, ?, 'ACTIVE', 'tok_x', '127.0.0.1', ?)`,
        [id(), owner.barbershopid, owner.userid]
      );
    });
    const rows: any = await db.query(`SELECT status, COUNT(*) AS c FROM payment_card WHERE barbershopid = ? GROUP BY status ORDER BY status`, [owner.barbershopid]);
    expect(rows.map((r: any) => [r.status, Number(r.c)])).toEqual([['ACTIVE', 1], ['REPLACED', 1], ['REJECTED', 1]]);
  });

  it('cartão só pode ser cadastrado por um usuário da própria barbearia', async () => {
    const a = await registerOwner('bm-card-a');
    const b = await registerOwner('bm-card-b');
    await expect(insertCard(a, 'ACTIVE', { created_by: b.userid })).rejects.toMatchObject({ code: 'ER_NO_REFERENCED_ROW_2' });
  });

  it('CT05: remessas numeradas por fatura, sem repetir o número', async () => {
    const owner = await registerOwner('bm-ct05');
    const sub = await subOf(owner);
    const card = await insertCard(owner);
    const invoice = await insertInvoice(sub.subscriptionid);
    await insertAttempt(invoice, card, 1);
    await expect(insertAttempt(invoice, card, 1)).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
    await expect(insertAttempt(invoice, card, 2)).resolves.toBeDefined();
  });

  it('models convertem DECIMAL, JSON e campos opcionais', async () => {
    const owner = await registerOwner('bm-models');
    const sub = await subOf(owner);
    const cardid = await insertCard(owner);
    const paymentid = await insertInvoice(sub.subscriptionid, { status: 'PAID', paid_value: 89.9, net_value: 86.12, refunded_value: 30 });
    const attemptid = await insertAttempt(paymentid, cardid, 1, {
      result: 'REFUSED', http_status: 400, error_code: 'invalid_creditCard', error_message: 'Transação não autorizada.',
      response_payload: JSON.stringify({ errors: [{ code: 'invalid_creditCard' }] }), duration_ms: 812,
    });

    const invoice = new Invoice(((await db.query(`SELECT * FROM subscription_payment WHERE paymentid = ?`, [paymentid])) as any)[0]);
    expect([invoice.getValue(), invoice.getPaidValue(), invoice.getNetValue(), invoice.getRefundedValue()]).toEqual([89.9, 89.9, 86.12, 30]);
    expect(invoice.isOpen()).toBe(false);
    expect(invoice.isPartiallyRefunded()).toBe(true);

    const attempt = new BillingAttempt(((await db.query(`SELECT * FROM billing_attempt WHERE attemptid = ?`, [attemptid])) as any)[0]);
    expect(attempt.getRequestPayload()).toEqual({ value: 89.9 });
    expect(attempt.getResponsePayload()).toEqual({ errors: [{ code: 'invalid_creditCard' }] });
    expect([attempt.getHttpStatus(), attempt.getDurationMs(), attempt.getValue()]).toEqual([400, 812, 89.9]);
    expect(attempt.isUnresolved()).toBe(false);
    expect(new BillingAttempt({ result: 'TIMEOUT' }).isUnresolved()).toBe(true);

    const card = new PaymentCard(((await db.query(`SELECT * FROM payment_card WHERE cardid = ?`, [cardid])) as any)[0]);
    const pub = card.toPublic();
    expect(pub).toMatchObject({ brand: 'MASTERCARD', last4: '8829', holder_name: 'JOAO DA SILVA', holder: { cpfCnpj: '52998224725', postalCode: '01310100' } });
    expect(JSON.stringify(pub)).not.toMatch(/tok_/); // a visão pública nunca expõe o token
    expect(card.isActive()).toBe(true);

    const subscription = new Subscription({ ...sub, sale_date: '2026-12-12 10:00:00', billing_anchor_day: '31' });
    expect([subscription.getSaleDate(), subscription.getBillingAnchorDay()]).toEqual(['2026-12-12 10:00:00', 31]);
  });

  it('nenhuma coluna para número, validade ou CVV do cartão', async () => {
    const cols: any = await db.query(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = DATABASE() AND table_name IN ('payment_card', 'billing_attempt')
          AND (column_name LIKE '%number%' AND column_name NOT IN ('attempt_number', 'holder_address_number')
               OR column_name LIKE '%cvv%' OR column_name LIKE '%ccv%' OR column_name LIKE '%expir%')`
    );
    expect(cols).toEqual([]);
  });
});
