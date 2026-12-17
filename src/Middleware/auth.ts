import db from '../dbConfig/db';
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
dotenv.config();

const JWT_SECRET = process.env.JWT_SECRET;

if (!JWT_SECRET) {
  process.exit(1);
}

const SECRET: string = JWT_SECRET;

interface AuthRequest extends Request {
  user?: any;
}

export const authenticateToken = (req: AuthRequest, res: Response, next: NextFunction) => {
  const authHeader = req.headers['authorization'];

  const token = authHeader && authHeader.split(' ')[1];
  
  if (!token) {
    return res.status(401).json({ success: false, message: "Acesso negado. Token não fornecido.", code: "TOKEN_MISSING" });
  }

  let decoded: any;
  
  try {
    decoded = jwt.verify(token, SECRET);

    if (!decoded || typeof decoded === 'string' || !decoded.userId) {
      return res.status(403).json({
        success: false,
        message: "Token inválido.",
        code: "INVALID_TOKEN"
      });
    }
  } catch (err: any) {
    return res.status(403).json({
      success: false,
      message: "Token inválido ou expirado.",
      code: "INVALID_TOKEN"
    });
  }

  try {
    // 2. Consulta o estado atual do usuário no banco.
    const rows: any = await db.query(
      `SELECT
        userid,
        username,
        email,
        role,
        active,
        barbershopid
       FROM users
       WHERE userid = ?
       LIMIT 1`,
      [decoded.userId]
    );

    if (rows.length === 0) {
      return res.status(401).json({
        success: false,
        message: "Usuário não encontrado.",
        code: "USER_NOT_FOUND"
      });
    }

    const user = rows[0];

    // 3. Impede o acesso de barbeiros desativados.
    if (user.role === 'barber' && Number(user.active) === 0) {
      return res.status(403).json({
        success: false,
        message: "Sua conta foi desativada pelo proprietário.",
        code: "ACCOUNT_DISABLED"
      });
    }

    // 4. Atualiza os dados de autenticação com os valores do banco.
    req.user = {
      ...decoded,
      userId: user.userid,
      username: user.username,
      email: user.email,
      role: user.role,
      barbershopid: user.barbershopid
    };

    next();

  } catch (err: any) {
    console.error("Error authenticating user:", err);

    return res.status(500).json({
      success: false,
      message: "Erro ao verificar autenticação.",
      code: "AUTHENTICATION_FAILED"
    });
  }
};

export const isOwner = (req: AuthRequest, res: Response, next: NextFunction) => {
  if (req.user?.role !== 'owner') {
    return res.status(403).json({
      success: false,
      message: "Acesso permitido apenas para o proprietário."
    });
  }
  next();
};