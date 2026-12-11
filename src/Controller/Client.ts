import db from '../dbConfig/db';
import { randomUUID } from 'crypto';
import { Client, Clients } from '../Model/Client';
import ApiResponse from '../Utils/apiResponse';
import { isBlank, isValidCpf, isValidEmail, isValidPhone, normalizeEmail, onlyDigits } from '../Utils/Validators';

/**
 * Valida os dados do cliente e normaliza no próprio objeto:
 * telefone e CPF só com dígitos, email em minúsculas, campos opcionais vazios como null.
 */
function validateClientData(client: Client): { isValid: boolean; errorMessage?: string; errorTag?: string } {
  const name = String(client.getName() ?? "").trim();
  const phone = client.getPhone();
  const cpf = client.getCpf();
  const email = client.getEmail();

  if (!name) {
    return { isValid: false, errorMessage: "Nome do cliente é obrigatório", errorTag: "MISSING_CLIENT_NAME" };
  }
  if (isBlank(phone)) {
    return { isValid: false, errorMessage: "Telefone do cliente é obrigatório", errorTag: "MISSING_CLIENT_PHONE" };
  }
  if (!isValidPhone(phone)) {
    return { isValid: false, errorMessage: "Telefone inválido", errorTag: "INVALID_CLIENT_PHONE" };
  }
  if (!isBlank(cpf) && !isValidCpf(cpf)) {
    return { isValid: false, errorMessage: "CPF inválido", errorTag: "INVALID_CLIENT_CPF" };
  }
  if (!isBlank(email) && !isValidEmail(email)) {
    return { isValid: false, errorMessage: "Email inválido", errorTag: "INVALID_CLIENT_EMAIL" };
  }

  client.setName(name);
  client.setPhone(onlyDigits(phone));
  client.setCpf(isBlank(cpf) ? null : onlyDigits(cpf));
  client.setEmail(isBlank(email) ? null : normalizeEmail(email));

  return { isValid: true };
}


async function getClient(req: any, res: any) {
  const barbershopId = req.user?.barbershopid;

  if (!barbershopId) {
    return ApiResponse.error(res, "Barbearia não identificada", "MISSING_barbershopid", 401);
  }

  try {
    const rows: any = await db.query(
      `SELECT c.*
       FROM client c
       INNER JOIN barbershopclient bc
         ON bc.clientid = c.clientid
       WHERE bc.barbershopid = ?
       AND bc.active = 1`,
      [barbershopId]
    );

    const clientsObj = new Clients();

    for (const row of rows) {
      clientsObj.add(new Client(row));
    }

    return ApiResponse.successList(res, {
      clients: clientsObj.list()
    }, "Clientes listados com sucesso");

  } catch (err: any) {
    console.error('Error fetching clients:', err);

    if (err.code === 'ECONNREFUSED' || err.code === 'ER_CON_COUNT_ERROR') {
      return ApiResponse.error(res, "Erro de conexão com o banco de dados", "DB_CONNECTION_ERROR", 500);
    }

    return ApiResponse.error(res, "Erro ao buscar lista de clientes", "DB_SELECT_FAILED", 500);
  }
}



async function createClient(req: any, res: any) {
  const barbershopId = req.user?.barbershopid;

  if (!barbershopId) {
    return ApiResponse.error(res, "Barbearia não identificada", "MISSING_barbershopid", 401);
  }

  try {
    const client = new Client(req.body);

    const validation = validateClientData(client);

    if (!validation.isValid) {
      return ApiResponse.error(res, validation.errorMessage!, validation.errorTag!, 400);
    }

    const existingClient: any = await db.query(
      `SELECT clientid FROM client WHERE clientphone = ?`,
      [client.getPhone()]
    );

    let clientID: string;

    if (client.getCpf()) {
      const cpfOwner: any = await db.query(
        `SELECT clientid FROM client WHERE clientcpf = ? LIMIT 1`,
        [client.getCpf()]
      );

      if (cpfOwner.length > 0 && cpfOwner[0].clientid !== existingClient[0]?.clientid) {
        return ApiResponse.error(res, "CPF já cadastrado para outro cliente", "CPF_ALREADY_EXISTS", 409);
      }
    }

    if (existingClient.length > 0) {
      clientID = existingClient[0].clientid;

    } else {
      
      clientID = randomUUID().slice(0, 30);

      const insertClient: any = await db.query(
        `INSERT INTO client (clientid, clientname, clientphone, clientcpf, clientemail)
         VALUES (?, ?, ?, ?, ?)`,
        [
          clientID,
          client.getName(),
          client.getPhone(),
          client.getCpf(),
          client.getEmail()
        ]
      );

      if (insertClient.affectedRows === 0) {
        return ApiResponse.error(res, "Não foi possível inserir o cliente", "DB_INSERT_FAILED", 500);
      }
    }

    const existingRelation: any = await db.query(
      `SELECT clientid
       FROM barbershopclient
       WHERE barbershopid = ? AND clientid = ?`,
      [barbershopId, clientID]
    );

    if (existingRelation.length > 0) {
      return ApiResponse.error(
        res,
        "Cliente já cadastrado nesta barbearia",
        "CLIENT_ALREADY_EXISTS",
        409
      );
    }

    const result: any = await db.query(
      `INSERT INTO barbershopclient (barbershopid, clientid)
       VALUES (?, ?)`,
      [barbershopId, clientID]
    );

    if (result.affectedRows > 0) {
      return ApiResponse.success(
        res,
        "Cliente criado com sucesso",
        { clientId: clientID },
        201
      );
    }

    return ApiResponse.error(res, "Não foi possível associar o cliente à barbearia", "DB_INSERT_FAILED", 500);

  } catch (err: any) {
    console.error('Error creating client:', err);

    if (err.code === 'ER_DUP_ENTRY') {
      if (String(err.sqlMessage || '').includes('uq_client_cpf')) {
        return ApiResponse.error(res, "CPF já cadastrado para outro cliente", "CPF_ALREADY_EXISTS", 409);
      }
      return ApiResponse.error(res, "Cliente já cadastrado", "DUPLICATE_CLIENT_ENTRY", 409);
    }

    return ApiResponse.error(res, "Erro interno ao criar cliente", "CREATE_CLIENT_FAILED", 500);
  }
}

/* ================ DEPRECATED. GLOBAL CLIENT MUST NOT BE EDITED BY BARBER
async function updateClient(req: any, res: any) {
  const barbershopId = req.user?.barbershopid;
  if (!barbershopId) {
    return ApiResponse.error(res, "Barbearia não identificada", "MISSING_barbershopid", 401);
  }

  try {
    const client = new Client(req.body);
    const clientId = req.params['id'];
    client.setId(clientId);

    const validation = validateClientData(client);
    if (!validation.isValid) {
      return ApiResponse.error(res, validation.errorMessage!, validation.errorTag!, 400);
    }

    
    const checkSql = `SELECT clientid FROM client WHERE clientid = ? AND barbershopid = ?`;
    const checkResult: any = await db.query(checkSql, [clientId, barbershopId]);

    if (checkResult.length === 0) {
      return ApiResponse.error(res, "Cliente não encontrado", "CLIENT_NOT_FOUND", 404);
    }

    const sql = `
      UPDATE client
      SET clientname = ?, clientphone = ?
      WHERE clientid = ? AND barbershopid = ?
    `;

    const result: any = await db.query(sql, [
      client.getName(), 
      client.getPhone(), 
      client.getId(),
      barbershopId
    ]);

    if (result.affectedRows > 0) {
      return ApiResponse.success(res, "Cliente atualizado com sucesso");
    }

    return ApiResponse.error(res, "Não foi possível atualizar o cliente", "DB_UPDATE_FAILED", 500);
  } catch (err: any) {
    console.error('Error updating client:', err);
    if (err.code === 'ER_DUP_ENTRY') {
      return ApiResponse.error(res, "Conflito de dados ao atualizar cliente", "DUPLICATE_CLIENT_ENTRY", 409);
    }
    return ApiResponse.error(res, "Erro interno ao atualizar cliente", "UPDATE_CLIENT_FAILED", 500);
  }
}
================ DEPRECATED.*/

async function deleteClient(req: any, res: any) {
  const barbershopId = req.user?.barbershopid;

  if (!barbershopId) {
    return ApiResponse.error(res, "Barbearia não identificada", "MISSING_barbershopid", 401);
  }

  try {
    const clientId = req.params['id'];

    const checkSql = `
      SELECT clientid
      FROM barbershopclient
      WHERE clientid = ?
      AND barbershopid = ?
      AND active = 1
    `;

    const checkResult: any = await db.query(checkSql, [
      clientId,
      barbershopId
    ]);

    if (checkResult.length === 0) {
      return ApiResponse.error(res, "Cliente não encontrado", "CLIENT_NOT_FOUND", 404);
    }

    const sql = `
      UPDATE barbershopclient
      SET active = 0
      WHERE clientid = ?
      AND barbershopid = ?
    `;

    const result: any = await db.query(sql, [
      clientId,
      barbershopId
    ]);

    if (result.affectedRows > 0) {
      return ApiResponse.success(res, "Cliente removido com sucesso");
    }

    return ApiResponse.error(res, "Não foi possível remover o cliente", "DB_DELETE_FAILED", 500);

  } catch (err: any) {
    console.error('Error deleting client:', err);

    return ApiResponse.error(res, "Erro interno ao remover cliente", "DELETE_CLIENT_FAILED", 500);
  }
}


export { getClient, createClient, deleteClient };