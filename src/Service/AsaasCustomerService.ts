import db from "../dbConfig/db";
import { paymentGateway, PaymentGateway } from "../Integration/Asaas";
import { Subscription } from "../Model/Subscription";
import { onlyDigits } from "../Utils/Validators";

/**
 * Cliente (pagador) da barbearia no Asaas. Usado pelo checkout e pelo embarque de cartão.
 * O pagador é a barbearia: nome da barbearia, CPF/CNPJ informado e contato do owner.
 */
export class AsaasCustomerService {
  constructor(private readonly gateway: PaymentGateway = paymentGateway) {}

  /**
   * Garante o customer no Asaas e devolve o id. Reaproveita o id guardado, ou o de uma tentativa anterior
   * (o Asaas aceita duplicados: busca pelo barbershopid), ou cria. Atualiza o CPF/CNPJ se mudou e grava
   * `barbershop.cpf_cnpj` e `subscription.asaas_customer_id` numa transação.
   */
  async ensureCustomer(sub: Subscription, barbershopid: string, userid: string, cpfCnpj: string): Promise<string> {
    const rows: any = await db.query(
      `SELECT b.barbershopname, b.cpf_cnpj, u.email, u.phone
         FROM barbershop b JOIN users u ON u.barbershopid = b.barbershopid
        WHERE b.barbershopid = ? AND u.userid = ?`,
      [barbershopid, userid]
    );
    const shop = rows[0];
    if (!shop) throw new Error(`Usuário ${userid} não pertence à barbearia ${barbershopid}`);

    const phone = onlyDigits(shop.phone);
    const contact = {
      email: shop.email,
      ...(phone.length === 11 ? { mobilePhone: phone } : phone.length === 10 ? { phone } : {}),
    };

    let customerId = sub.getAsaasCustomerId();
    let knownCpfCnpj: string | null = shop.cpf_cnpj;

    if (!customerId) {
      const existing = await this.gateway.findCustomerByExternalReference(barbershopid);
      if (existing) {
        customerId = existing.id;
        knownCpfCnpj = existing.cpfCnpj;
      } else {
        const created = await this.gateway.createCustomer({ name: shop.barbershopname, cpfCnpj, externalReference: barbershopid, ...contact });
        customerId = created.id;
        knownCpfCnpj = cpfCnpj;
        await this.gateway.keepOnlyEmailNotifications(customerId);
      }
    }

    if (onlyDigits(knownCpfCnpj) !== cpfCnpj) {
      await this.gateway.updateCustomer(customerId, { cpfCnpj });
    }

    await db.transaction(async (tx) => {
      await tx.query(`UPDATE barbershop SET cpf_cnpj = ? WHERE barbershopid = ?`, [cpfCnpj, barbershopid]);
      await tx.query(`UPDATE subscription SET asaas_customer_id = ? WHERE subscriptionid = ?`, [customerId, sub.getSubscriptionId()]);
    });
    sub.setAsaasCustomerId(customerId);

    return customerId;
  }
}
