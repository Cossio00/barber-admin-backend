import db from '../dbConfig/db';
import { randomUUID } from 'crypto';
import { User } from '../Model/User';
import ApiResponse from '../Utils/apiResponse';
import bcrypt from 'bcrypt';
import { isBlank, isValidEmail, isValidPhone, normalizeEmail, onlyDigits } from '../Utils/Validators';
import { getOrCreateSubscription, getPlanLimits } from '../Service/SubscriptionService';

// ======================================================
// AUXILIAR: Verificação de proprietário
// ======================================================

const isOwner = (req: any) => req.user?.role === 'owner';

// ======================================================
// AUXILIAR: Limite de profissionais do plano (card 13)
// ======================================================

class PlanLimitError extends Error {
  constructor(readonly maxBarbers: number) {
    super('PLAN_LIMIT_REACHED');
  }
}

/** Dentro da transação (trava a assinatura): profissionais ativos, dono incluso, já no limite → PlanLimitError. */
async function assertWithinPlanLimit(tx: { query: (sql: string, params?: any[]) => Promise<any> }, barbershopid: string) {
  const { maxBarbers, active } = await getPlanLimits(tx, barbershopid);
  if (maxBarbers !== null && active >= maxBarbers) throw new PlanLimitError(maxBarbers);
}

const planLimitResponse = (res: any, err: PlanLimitError) =>
  ApiResponse.error(
    res,
    `Seu plano permite até ${err.maxBarbers} profissionais (incluindo você). Faça upgrade para adicionar mais.`,
    'PLAN_LIMIT_REACHED',
    403
  );

// ======================================================
// 1. CADASTRAR BARBEIRO
// ======================================================

async function createBarber(req: any, res: any) {
  try {
    const barbershopid = req.user?.barbershopid;

    if (!isOwner(req)) {
      return ApiResponse.error(
        res,
        "Apenas o proprietário pode cadastrar barbeiros",
        "FORBIDDEN",
        403
      );
    }

    if (!barbershopid) {
      return ApiResponse.error(
        res,
        "Barbearia não identificada",
        "MISSING_BARBERSHOP_ID",
        401
      );
    }

    const { username, email, password, phone } = req.body;

    if (
      typeof username !== 'string' ||
      !username.trim() ||
      typeof email !== 'string' ||
      !email.trim() ||
      typeof password !== 'string' ||
      !password
    ) {
      return ApiResponse.error(
        res,
        "Nome, email e senha são obrigatórios",
        "MISSING_FIELDS",
        400
      );
    }

    if (password.length < 8) {
      return ApiResponse.error(
        res,
        "A senha deve possuir pelo menos 8 caracteres",
        "INVALID_PASSWORD",
        400
      );
    }

    if (!isValidEmail(email)) {
      return ApiResponse.error(
        res,
        "Email inválido",
        "INVALID_EMAIL",
        400
      );
    }

    if (!isBlank(phone) && !isValidPhone(phone)) {
      return ApiResponse.error(
        res,
        "Telefone inválido",
        "INVALID_PHONE",
        400
      );
    }

    const normalizedEmail = normalizeEmail(email);
    const normalizedUsername = username.trim();
    const normalizedPhone = isBlank(phone) ? null : onlyDigits(phone);

    const existingUser: any = await db.query(
      "SELECT userid FROM users WHERE email = ?",
      [normalizedEmail]
    );

    if (existingUser.length > 0) {
      return ApiResponse.error(
        res,
        "Este email já está cadastrado",
        "EMAIL_ALREADY_EXISTS",
        409
      );
    }

    const userId = randomUUID().slice(0, 30);
    const passwordHash = await bcrypt.hash(password, 10);

    const user = new User({
      userid: userId,
      username: normalizedUsername,
      email: normalizedEmail,
      password_hash: passwordHash,
      phone: normalizedPhone,
      role: 'barber',
      barbershopid
    });

    const userSql = `
      INSERT INTO users (
        userid,
        username,
        email,
        password_hash,
        phone,
        role,
        barbershopid
      )
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `;

    await getOrCreateSubscription(barbershopid);
    const result: any = await db.transaction(async (tx) => {
      await assertWithinPlanLimit(tx, barbershopid);
      return tx.query(userSql, [
        user.getUserId(),
        user.getUsername(),
        user.getEmail(),
        user.getPasswordHash(),
        user.getPhone(),
        user.getRole(),
        barbershopid
      ]);
    });

    if (result.affectedRows > 0) {
      return ApiResponse.success(
        res,
        "Barbeiro cadastrado com sucesso!",
        {
          user: {
            userid: userId,
            username: normalizedUsername,
            email: normalizedEmail,
            phone: normalizedPhone,
            role: 'barber',
            active: 1
          }
        },
        201
      );
    }

    return ApiResponse.error(
      res,
      "Não foi possível criar o barbeiro",
      "CREATE_FAILED",
      500
    );

  } catch (err: any) {
    if (err instanceof PlanLimitError) return planLimitResponse(res, err);
    console.error('Error creating barber:', err);

    if (err.code === 'ER_DUP_ENTRY') {
      return ApiResponse.error(
        res,
        "Este email já está cadastrado",
        "EMAIL_ALREADY_EXISTS",
        409
      );
    }

    return ApiResponse.error(
      res,
      "Erro interno ao cadastrar barbeiro",
      "CREATE_USER_FAILED",
      500
    );
  }
}

// ======================================================
// 2. LISTAR BARBEIROS DA BARBEARIA
// ======================================================

async function listBarbers(req: any, res: any) {
  try {
    if (!isOwner(req)) {
      return ApiResponse.error(
        res,
        "Apenas o proprietário pode visualizar os barbeiros",
        "FORBIDDEN",
        403
      );
    }

    const barbershopid = req.user?.barbershopid;

    if (!barbershopid) {
      return ApiResponse.error(
        res,
        "Barbearia não identificada",
        "MISSING_BARBERSHOP_ID",
        401
      );
    }

    const sql = `
      SELECT
        userid,
        username,
        email,
        phone,
        role,
        active,
        created_at,
        updated_at
      FROM users
      WHERE barbershopid = ?
        AND role = 'barber'
      ORDER BY username ASC
    `;

    const barbers: any = await db.query(sql, [barbershopid]);

    return ApiResponse.success(
      res,
      "Barbeiros listados com sucesso!",
      {
        barbers,
        total: barbers.length
      },
      200
    );

  } catch (err: any) {
    console.error('Error listing barbers:', err);

    return ApiResponse.error(
      res,
      "Erro interno ao listar barbeiros",
      "LIST_BARBERS_FAILED",
      500
    );
  }
}

// ======================================================
// 3. EDITAR BARBEIRO
// ======================================================

async function updateBarber(req: any, res: any) {
  try {
    if (!isOwner(req)) {
      return ApiResponse.error(
        res,
        "Apenas o proprietário pode editar barbeiros",
        "FORBIDDEN",
        403
      );
    }

    const barbershopid = req.user?.barbershopid;
    const { id } = req.params;

    if (!barbershopid) {
      return ApiResponse.error(
        res,
        "Barbearia não identificada",
        "MISSING_BARBERSHOP_ID",
        401
      );
    }

    if (!id) {
      return ApiResponse.error(
        res,
        "Identificador do barbeiro não informado",
        "MISSING_USER_ID",
        400
      );
    }

    const { username, email, phone } = req.body;

    // Verifica se o barbeiro pertence à barbearia
    const existingBarber: any = await db.query(
      `
        SELECT userid
        FROM users
        WHERE userid = ?
          AND barbershopid = ?
          AND role = 'barber'
        LIMIT 1
      `,
      [id, barbershopid]
    );

    if (existingBarber.length === 0) {
      return ApiResponse.error(
        res,
        "Barbeiro não encontrado",
        "BARBER_NOT_FOUND",
        404
      );
    }

    // Montagem dinâmica dos campos que serão atualizados
    const fields: string[] = [];
    const values: any[] = [];

    if (username !== undefined) {
      if (typeof username !== 'string' || !username.trim()) {
        return ApiResponse.error(
          res,
          "Nome inválido",
          "INVALID_USERNAME",
          400
        );
      }

      fields.push("username = ?");
      values.push(username.trim());
    }

    if (email !== undefined) {
      if (
        !isValidEmail(email)
      ) {
        return ApiResponse.error(
          res,
          "Email inválido",
          "INVALID_EMAIL",
          400
        );
      }

      const normalizedEmail = normalizeEmail(email);

      const emailInUse: any = await db.query(
        `
          SELECT userid
          FROM users
          WHERE email = ?
            AND userid <> ?
          LIMIT 1
        `,
        [normalizedEmail, id]
      );

      if (emailInUse.length > 0) {
        return ApiResponse.error(
          res,
          "Este email já está sendo utilizado",
          "EMAIL_ALREADY_EXISTS",
          409
        );
      }

      fields.push("email = ?");
      values.push(normalizedEmail);
    }

    if (phone !== undefined) {
      if (!isBlank(phone) && (typeof phone !== 'string' || !isValidPhone(phone))) {
        return ApiResponse.error(
          res,
          "Telefone inválido",
          "INVALID_PHONE",
          400
        );
      }

      fields.push("phone = ?");
      values.push(isBlank(phone) ? null : onlyDigits(phone));
    }

    if (fields.length === 0) {
      return ApiResponse.error(
        res,
        "Nenhum campo válido foi informado para atualização",
        "NO_FIELDS_TO_UPDATE",
        400
      );
    }

    values.push(id, barbershopid);

    const updateSql = `
      UPDATE users
      SET ${fields.join(", ")},
          updated_at = CURRENT_TIMESTAMP
      WHERE userid = ?
        AND barbershopid = ?
        AND role = 'barber'
    `;

    await db.query(updateSql, values);

    return ApiResponse.success(
      res,
      "Barbeiro atualizado com sucesso!",
      {
        userid: id
      },
      200
    );

  } catch (err: any) {
    console.error('Error updating barber:', err);

    if (err.code === 'ER_DUP_ENTRY') {
      return ApiResponse.error(
        res,
        "Este email já está sendo utilizado",
        "EMAIL_ALREADY_EXISTS",
        409
      );
    }

    return ApiResponse.error(
      res,
      "Erro interno ao atualizar barbeiro",
      "UPDATE_BARBER_FAILED",
      500
    );
  }
}


async function deactivateBarber(req: any, res: any) {
  try {
    if (!isOwner(req)) {
      return ApiResponse.error(
        res,
        "Apenas o proprietário pode desativar barbeiros",
        "FORBIDDEN",
        403
      );
    }

    const barbershopid = req.user?.barbershopid;
    const { id } = req.params;

    if (!barbershopid) {
      return ApiResponse.error(
        res,
        "Barbearia não identificada",
        "MISSING_BARBERSHOP_ID",
        401
      );
    }

    const result: any = await db.query(
      `
        UPDATE users
        SET active = 0,
            updated_at = CURRENT_TIMESTAMP
        WHERE userid = ?
          AND barbershopid = ?
          AND role = 'barber'
          AND active = 1
      `,
      [id, barbershopid]
    );

    if (result.affectedRows === 0) {
      return ApiResponse.error(
        res,
        "Barbeiro não encontrado ou já desativado",
        "BARBER_NOT_FOUND_OR_INACTIVE",
        404
      );
    }

    return ApiResponse.success(
      res,
      "Barbeiro desativado com sucesso!",
      { userid: id, active: 0 },
      200
    );

  } catch (err: any) {
    console.error("Error deactivating barber:", err);

    return ApiResponse.error(
      res,
      "Erro interno ao desativar barbeiro",
      "DEACTIVATE_BARBER_FAILED",
      500
    );
  }
}

async function reactivateBarber(req: any, res: any) {
  try {
    if (!isOwner(req)) {
      return ApiResponse.error(
        res,
        "Apenas o proprietário pode reativar barbeiros",
        "FORBIDDEN",
        403
      );
    }

    const barbershopid = req.user?.barbershopid;
    const { id } = req.params;

    if (!barbershopid) {
      return ApiResponse.error(
        res,
        "Barbearia não identificada",
        "MISSING_BARBERSHOP_ID",
        401
      );
    }

    await getOrCreateSubscription(barbershopid);
    const result: any = await db.transaction(async (tx) => {
      const inactive: any = await tx.query(
        `SELECT userid FROM users WHERE userid = ? AND barbershopid = ? AND role = 'barber' AND active = 0 FOR UPDATE`,
        [id, barbershopid]
      );
      if (inactive.length === 0) return { affectedRows: 0 };
      await assertWithinPlanLimit(tx, barbershopid);
      return tx.query(
        `
          UPDATE users
          SET active = 1,
              updated_at = CURRENT_TIMESTAMP
          WHERE userid = ?
            AND barbershopid = ?
            AND role = 'barber'
            AND active = 0
        `,
        [id, barbershopid]
      );
    });

    if (result.affectedRows === 0) {
      return ApiResponse.error(
        res,
        "Barbeiro não encontrado ou já ativo",
        "BARBER_NOT_FOUND_OR_ACTIVE",
        404
      );
    }

    return ApiResponse.success(
      res,
      "Barbeiro reativado com sucesso!",
      { userid: id, active: 1 },
      200
    );

  } catch (err: any) {
    if (err instanceof PlanLimitError) return planLimitResponse(res, err);
    console.error("Error reactivating barber:", err);

    return ApiResponse.error(
      res,
      "Erro interno ao reativar barbeiro",
      "REACTIVATE_BARBER_FAILED",
      500
    );
  }
}


export {
  createBarber,
  listBarbers,
  updateBarber,
  deactivateBarber,
  reactivateBarber
};