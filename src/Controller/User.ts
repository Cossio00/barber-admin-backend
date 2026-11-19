import db from '../dbConfig/db';
import { randomUUID } from 'crypto';
import { User } from '../Model/User';
import ApiResponse from '../Utils/apiResponse';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
dotenv.config();

const JWT_SECRET = process.env.JWT_SECRET

if (!JWT_SECRET) {
  process.exit(1);
}

const SECRET: string = JWT_SECRET;

async function createUser(req: any, res: any) {
  try {
    const barbershopid = req.user?.barbershopid;
    const currentUserRole = req.user?.role;

    if (!barbershopid) {
      return ApiResponse.error(res, "Barbearia não identificada", "MISSING_BARBERSHOP_ID", 401);
    }

    if (currentUserRole !== 'owner') {
      return ApiResponse.error(res, "Apenas o proprietário pode cadastrar barbeiros", "FORBIDDEN", 403);
    }

    const { username, email, password, phone } = req.body;

    if (!username || !email || !password) {
      return ApiResponse.error(res, "Nome, email e senha são obrigatórios", "MISSING_FIELDS", 400);
    }

    const existingUser: any = await db.query(
      "SELECT email FROM users WHERE email = ?",
      [email]
    );

    if (existingUser.length > 0) {
      return ApiResponse.error(res, "Este email já está cadastrado", "EMAIL_ALREADY_EXISTS", 409);
    }

    const userId = randomUUID().slice(0, 30);
    const saltRounds = 10;
    const passwordHash = await bcrypt.hash(password, saltRounds);

    const user = new User({
      userid: userId,
      username,
      email,
      password_hash: passwordHash,
      phone,
      role: 'barber',
      barbershopid
    });

    const userSql = `
      INSERT INTO users (userid, username, email, password_hash, phone, role, barbershopid)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `;

    const result: any = await db.query(userSql, [
      user.getUserId(),
      user.getUsername(),
      user.getEmail(),
      user.getPasswordHash(),
      user.getPhone(),
      user.getRole(),
      barbershopid
    ]);

    if (result.affectedRows > 0) {
      return ApiResponse.success(res, "Barbeiro cadastrado com sucesso!", {
        user: {
          userid: userId,
          username,
          email,
          role: 'barber',
          phone: phone || null
        }
      }, 201);
    }

    return ApiResponse.error(res, "Não foi possível criar o barbeiro", "CREATE_FAILED", 500);
  } catch (err: any) {
    console.error('Error creating barber:', err);
    return ApiResponse.error(res, "Erro interno ao cadastrar barbeiro", "CREATE_USER_FAILED", 500);
  }
}

export { createUser };