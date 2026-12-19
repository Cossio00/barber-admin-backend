import db from "../dbConfig/db";
import { Category, Categories } from "../Model/Category";
import ApiResponse from "../Utils/apiResponse";

async function getAllowPriceOverride(barbershopid: string): Promise<boolean> {
  const rows: any = await db.query(
    `SELECT barbershopallowpriceoverride AS allow FROM barbershop WHERE barbershopid = ?`,
    [barbershopid]
  );
  return rows.length > 0 && Number(rows[0].allow) === 1;
}

async function getCategory(req: any, res: any) {
  const barbershopid = req.user?.barbershopid;
  const userId = (req.query?.userid as string) || req.user?.userId;
  const onlyOffered = req.query?.onlyOffered === "true";

  if (!barbershopid) {
    return ApiResponse.error(res, "Barbearia não identificada", "MISSING_BARBERSHOP_ID", 401);
  }

  try {
    const sql = `
      SELECT
        c.categoryid,
        c.categorydescription,
        c.categoryvalue,
        c.categoryduration,
        c.categoryactive,
        COALESCE(cu.active, 0) AS offered,
        cu.customvalue,
        CASE
          WHEN b.barbershopallowpriceoverride = 1 AND cu.customvalue IS NOT NULL
            THEN cu.customvalue
          ELSE c.categoryvalue
        END AS effectivevalue
      FROM category c
      JOIN barbershop b ON b.barbershopid = c.barbershopid
      LEFT JOIN categoryuser cu
             ON cu.categoryid = c.categoryid AND cu.userid = ?
      WHERE c.barbershopid = ?
      ${onlyOffered ? "AND c.categoryactive = 1 AND cu.active = 1" : ""}
      ORDER BY c.categorydescription
    `;
 
    const rows: any = await db.query(sql, [userId, barbershopid]);
    const allowPriceOverride = await getAllowPriceOverride(barbershopid);
 
    const categories = rows.map((row: any) => ({
      categoryid: row.categoryid,
      categorydescription: row.categorydescription,
      categoryvalue: row.categoryvalue,
      categoryduration: row.categoryduration,
      categoryactive: Number(row.categoryactive) === 1,
      offered: Number(row.offered) === 1,
      customvalue: row.customvalue,
      effectivevalue: row.effectivevalue,
    }));
 
    return ApiResponse.successList(
      res,
      { categories, allowPriceOverride, isOwner: req.user?.role === "owner" },
      "Categorias listadas com sucesso"
    );
  } catch (err: any) {
    console.error("Error fetching categories:", err);
  
    return ApiResponse.error(res, "Erro ao buscar lista de categorias", "DB_SELECT_FAILED", 500);
  }
}

async function createCategory(req: any, res: any) {
  const barbershopid = req.user?.barbershopid;
 
  if (!barbershopid) {
    return ApiResponse.error(res, "Barbearia não identificada", "MISSING_BARBERSHOP_ID", 401);
  }
 
  try {
 
    const category = new Category(req.body);
    const description = String(category.getDescription() ?? "").trim();
    const value = Number(category.getValue());
 
    if (!description || Number.isNaN(value) || value < 0) {
      return ApiResponse.error(res, "Descrição e valor válidos são obrigatórios", "INVALID_CATEGORY", 400);
    }
 
    const result: any = await db.query(
      `INSERT INTO category (categorydescription, categoryvalue, barbershopid) VALUES (?, ?, ?)`,
      [description, value, barbershopid]
    );
 
    if (result.affectedRows > 0) {
      const generatedId = result.insertId;

      // o owner que criou já passa a realizar o serviço
      try {
        await db.query(
          `INSERT INTO categoryuser (categoryid, userid, barbershopid, active)
          VALUES (?, ?, ?, 1)
          ON DUPLICATE KEY UPDATE active = 1`,
          [generatedId, req.user?.userId, barbershopid]
        );
      } catch (linkErr: any) {
        // a categoria já existe: não derruba a criação, o owner ainda pode marcar "Realizo" na tela
        console.error("Error linking owner to new category:", linkErr);
      }

      return ApiResponse.success(res, "Categoria criada com sucesso", { categoryId: generatedId }, 201);
    }
 
    return ApiResponse.error(res, "Não foi possível inserir a categoria", "DB_INSERT_FAILED", 500);
  } catch (err: any) {
    console.error("Error creating category:", err);
 
    if (err.code === "ER_DUP_ENTRY") {
      return ApiResponse.error(res, "Já existe uma categoria com esse nome", "DUPLICATE_CATEGORY_ENTRY", 409);
    }
    return ApiResponse.error(res, "Erro interno ao criar categoria", "CREATE_CATEGORY_FAILED", 500);
  }
}

async function updateCategory(req: any, res: any) {
  const barbershopid = req.user?.barbershopid;
  if (!barbershopid) {
    return ApiResponse.error(res, "Barbearia não identificada", "MISSING_BARBERSHOP_ID", 401);
  }
 
  try {
    const category = new Category(req.body);
    const categoryId = req.params["id"];
    category.setId(categoryId);
 
    const description = String(category.getDescription() ?? "").trim();
    const value = Number(category.getValue());
 
    if (!description || Number.isNaN(value) || value < 0) {
      return ApiResponse.error(res, "Descrição e valor válidos são obrigatórios", "INVALID_CATEGORY", 400);
    }
 
    const checkResult: any = await db.query(
      `SELECT categoryid FROM category WHERE categoryid = ? AND barbershopid = ?`,
      [categoryId, barbershopid]
    );
 
    if (checkResult.length === 0) {
      return ApiResponse.error(res, "Categoria não encontrada", "CATEGORY_NOT_FOUND", 404);
    }
 
    const sets = ["categorydescription = ?", "categoryvalue = ?"];
    const params: any[] = [description, value];
 
    if (req.body?.categoryactive !== undefined) {
      sets.push("categoryactive = ?");
      params.push(req.body.categoryactive ? 1 : 0);
    }
 
    params.push(categoryId, barbershopid);
 
    const result: any = await db.query(
      `UPDATE category SET ${sets.join(", ")} WHERE categoryid = ? AND barbershopid = ?`,
      params
    );
 
    if (result.affectedRows > 0) {
      return ApiResponse.success(res, "Categoria atualizada com sucesso");
    }
 
    return ApiResponse.error(res, "Não foi possível atualizar a categoria", "DB_UPDATE_FAILED", 500);
  } catch (err: any) {
    console.error("Error updating category:", err);
 
    if (err.code === "ER_DUP_ENTRY") {
      return ApiResponse.error(res, "Já existe uma categoria com esse nome", "DUPLICATE_CATEGORY_ENTRY", 409);
    }
    return ApiResponse.error(res, "Erro interno ao atualizar categoria", "UPDATE_CATEGORY_FAILED", 500);
  }
}

async function deleteCategory(req: any, res: any) {
  const barbershopid = req.user?.barbershopid;
  if (!barbershopid) {
    return ApiResponse.error(res, "Barbearia não identificada", "MISSING_BARBERSHOP_ID", 401);
  }
 
  try {
    const categoryId = req.params["id"];
 
    const checkResult: any = await db.query(
      `SELECT categoryid FROM category WHERE categoryid = ? AND barbershopid = ?`,
      [categoryId, barbershopid]
    );
 
    if (checkResult.length === 0) {
      return ApiResponse.error(res, "Categoria não encontrada", "CATEGORY_NOT_FOUND", 404);
    }
 
    const used: any = await db.query(
      `SELECT 1 FROM service WHERE servicecategoryid = ? AND barbershopid = ? LIMIT 1`,
      [categoryId, barbershopid]
    );
 
    if (used.length > 0) {
      return ApiResponse.error(
        res,
        "Esta categoria já foi usada em atendimentos. Desative-a em vez de excluir.",
        "CATEGORY_HAS_DEPENDENCIES",
        409
      );
    }
 
    // vínculos dos barbeiros primeiro (FK), depois a categoria
    await db.query(`DELETE FROM categoryuser WHERE categoryid = ? AND barbershopid = ?`, [
      categoryId,
      barbershopid,
    ]);
 
    const result: any = await db.query(
      `DELETE FROM category WHERE categoryid = ? AND barbershopid = ?`,
      [categoryId, barbershopid]
    );
 
    if (result.affectedRows > 0) {
      return ApiResponse.success(res, "Categoria removida com sucesso");
    }
 
    return ApiResponse.error(res, "Não foi possível remover a categoria", "DB_DELETE_FAILED", 500);
  } catch (err: any) {
    console.error("Error deleting category:", err);
 
    if (err.code === "ER_ROW_IS_REFERENCED_2" || err.code === "ER_ROW_IS_REFERENCED") {
      return ApiResponse.error(
        res,
        "Não é possível excluir categoria pois existem registros vinculados",
        "CATEGORY_HAS_DEPENDENCIES",
        409
      );
    }
 
    return ApiResponse.error(res, "Erro interno ao remover categoria", "DELETE_CATEGORY_FAILED", 500);
  }
}

async function saveMyCategories(req: any, res: any) {
  const barbershopid = req.user?.barbershopid;
  const userId = req.user?.userId;
 
  if (!barbershopid || !userId) {
    return ApiResponse.error(res, "Barbearia não identificada", "MISSING_BARBERSHOP_ID", 401);
  }
 
  try {
    const items = req.body?.categories;
    if (!Array.isArray(items)) {
      return ApiResponse.error(res, "Lista de categorias inválida", "INVALID_PAYLOAD", 400);
    }
    if (items.length === 0) {
      return ApiResponse.success(res, "Categorias salvas com sucesso");
    }
 
    const byId = new Map<number, { active: number; customvalue: number | null }>();
    for (const item of items) {
      const id = Number(item?.categoryid);
      if (!Number.isInteger(id)) {
        return ApiResponse.error(res, "Categoria inválida", "INVALID_PAYLOAD", 400);
      }
 
      let custom: number | null = null;
      if (item.customvalue !== undefined && item.customvalue !== null && item.customvalue !== "") {
        custom = Number(item.customvalue);
        if (Number.isNaN(custom) || custom < 0) {
          return ApiResponse.error(res, "Preço personalizado inválido", "INVALID_CUSTOM_VALUE", 400);
        }
      }
 
      byId.set(id, { active: item.active ? 1 : 0, customvalue: custom });
    }
 
    const ids = [...byId.keys()];
    const placeholders = ids.map(() => "?").join(",");
 
    // todas as categorias precisam ser da barbearia do usuário
    const valid: any = await db.query(
      `SELECT categoryid FROM category WHERE barbershopid = ? AND categoryid IN (${placeholders})`,
      [barbershopid, ...ids]
    );
    if (valid.length !== ids.length) {
      return ApiResponse.error(res, "Categoria não encontrada", "CATEGORY_NOT_FOUND", 404);
    }
 
    const allowOverride = await getAllowPriceOverride(barbershopid);
 
    const valuesSql = ids.map(() => "(?, ?, ?, ?, ?)").join(", ");
    const params: any[] = [];
    for (const [id, v] of byId) {
      params.push(id, userId, barbershopid, v.active, allowOverride ? v.customvalue : null);
    }
 
    const onDup = allowOverride
      ? "active = VALUES(active), customvalue = VALUES(customvalue)"
      : "active = VALUES(active)";
 
    await db.query(
      `INSERT INTO categoryuser (categoryid, userid, barbershopid, active, customvalue)
       VALUES ${valuesSql}
       ON DUPLICATE KEY UPDATE ${onDup}`,
      params
    );
 
    return ApiResponse.success(res, "Categorias salvas com sucesso");
  } catch (err: any) {
    console.error("Error saving user categories:", err);
    return ApiResponse.error(res, "Erro interno ao salvar categorias", "SAVE_USER_CATEGORIES_FAILED", 500);
  }
}

async function updateCategorySettings(req: any, res: any) {
  const barbershopid = req.user?.barbershopid;
  if (!barbershopid) {
    return ApiResponse.error(res, "Barbearia não identificada", "MISSING_BARBERSHOP_ID", 401);
  }
 
  try {
 
    if (typeof req.body?.allowPriceOverride !== "boolean") {
      return ApiResponse.error(res, "Informe allowPriceOverride (true/false)", "INVALID_PAYLOAD", 400);
    }
 
    await db.query(
      `UPDATE barbershop SET barbershopallowpriceoverride = ? WHERE barbershopid = ?`,
      [req.body.allowPriceOverride ? 1 : 0, barbershopid]
    );
 
    return ApiResponse.success(res, "Configuração atualizada com sucesso");
  } catch (err: any) {
    console.error("Error updating category settings:", err);
    return ApiResponse.error(res, "Erro interno ao atualizar configuração", "UPDATE_SETTINGS_FAILED", 500);
  }
}

export { getCategory, createCategory, updateCategory, deleteCategory, saveMyCategories, updateCategorySettings };