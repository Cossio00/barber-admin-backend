
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
import db from '../dbConfig/db';

dotenv.config();

const JWT_SECRET = process.env.JWT_SECRET;

if (!JWT_SECRET) {
  process.exit(1);
}

const SECRET: string = JWT_SECRET;

interface AuthRequest extends Request {
  user?: any;
}

export const authenticateToken = async (req: AuthRequest, res: Response, next: NextFunction) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({
      success: false,
      message: "Acesso negado. Token não fornecido."
    });
  }

  try {
    const decoded: any = jwt.verify(token, SECRET);

    // Somente barbeiros precisam passar pela verificação de atividade.
    if (decoded.role === 'barber') {
      const users: any = await db.query(
        `SELECT active
         FROM users
         WHERE userid = ? AND role = 'barber'
         LIMIT 1`,
        [decoded.userId]
      );

      // Usuário inexistente ou desativado não pode continuar usando o token.
      if (users.length === 0 || Number(users[0].active) === 0) {
        return res.status(403).json({
          success: false,
          error: "ACCOUNT_DISABLED",
          message: "Sua conta foi desativada pelo proprietário da barbearia."
        });
      }
    }

    req.user = decoded;
    next();

  } catch (err: any) {
    if (err.name === 'JsonWebTokenError' || err.name === 'TokenExpiredError') {
      return res.status(403).json({
        success: false,
        message: "Token inválido ou expirado."
      });
    }

    console.error("Erro ao validar autenticação:", err);

    return res.status(500).json({
      success: false,
      message: "Erro ao validar autenticação."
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
