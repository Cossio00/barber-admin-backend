import db from "../dbConfig/db";
import { randomUUID } from "crypto";
import ApiResponse from "../Utils/apiResponse";
import { isBlank, isValidCpf, isValidPhone, onlyDigits } from "../Utils/Validators";
import { getAvailableTimes, isValidDate, isValidTime } from "../Utils/ScheduleUtils";
import { getBarbershopAccess } from "../Service/SubscriptionService";


async function getBarbershopIdBySlug(slug: string): Promise<string | null> {
  const rows: any = await db.query(
    `SELECT barbershopid FROM barbershop WHERE barbershopslug = ? LIMIT 1`,
    [slug]
  );
  return rows.length === 0 ? null : rows[0].barbershopid;
}

/** Serviço ativo que pertence a um barbeiro ativo da barbearia. */
/** Serviço ativo que o barbeiro (ativo) realiza, com o preço efetivo. */
async function loadBookableCategory(barbershopId: string, barberId: string, categoryId: number): Promise<any | null> {
  const rows: any = await db.query(
    `SELECT c.categoryid, c.categoryduration,
            CASE
              WHEN b.barbershopallowpriceoverride = 1 AND cu.customvalue IS NOT NULL
                THEN cu.customvalue
              ELSE c.categoryvalue
            END AS categoryvalue
       FROM category c
       JOIN barbershop b ON b.barbershopid = c.barbershopid
       JOIN categoryuser cu ON cu.categoryid = c.categoryid
                           AND cu.barbershopid = c.barbershopid
                           AND cu.userid = ?
                           AND cu.active = 1
       JOIN users u ON u.userid = cu.userid AND u.barbershopid = c.barbershopid
      WHERE c.categoryid = ? AND c.barbershopid = ?
        AND c.categoryactive = 1 AND u.active = 1
      LIMIT 1`,
    [barberId, categoryId, barbershopId]
  );
  return rows.length === 0 ? null : rows[0];
}

/** Agendamento online só funciona para barbearia com acesso completo (fora do modo somente leitura). */
async function isBookingAvailable(barbershopId: string): Promise<boolean> {
  const { access } = await getBarbershopAccess(barbershopId);
  return access === "full";
}

function dbErrorResponse(res: any, err: any, message: string, code: string) {
  console.error(message, err);
  if (err.code === "ECONNREFUSED" || err.code === "ER_CON_COUNT_ERROR") {
    return ApiResponse.error(res, "Erro de conexão com o banco de dados", "DB_CONNECTION_ERROR", 500);
  }
  return ApiResponse.error(res, message, code, 500);
}

/* ------------------------------------------------------------------------- */
/* GET /public/:slug  ->  barbearia + cards dos barbeiros                    */
/* ------------------------------------------------------------------------- */
async function getPublicBarbershop(req: any, res: any) {
  const { slug } = req.params;
  if (!slug) return ApiResponse.error(res, "Slug da barbearia não informado", "MISSING_SLUG", 400);

  try {
    const barbershopRows: any = await db.query(
      `SELECT barbershopid, barbershopname, barbershopslug
         FROM barbershop WHERE barbershopslug = ? LIMIT 1`,
      [slug]
    );
    if (barbershopRows.length === 0) {
      return ApiResponse.error(res, "Barbearia não encontrada", "BARBERSHOP_NOT_FOUND", 404);
    }
    const barbershop = barbershopRows[0];

    if (!(await isBookingAvailable(barbershop.barbershopid))) {
      return ApiResponse.success(res, "Agendamento online indisponível para esta barbearia", {
        available: false,
        barbershop,
        barbers: [],
      });
    }

    // Só lista barbeiros ativos que tenham jornada configurada
    const barbers: any = await db.query(
      `SELECT u.userid AS barberid, u.username AS barbername
         FROM users u
        WHERE u.barbershopid = ? AND u.active = 1
          AND EXISTS (SELECT 1 FROM work_schedule ws WHERE ws.userid = u.userid AND ws.active = 1)
        ORDER BY u.username`,
      [barbershop.barbershopid]
    );

    return ApiResponse.success(res, "Dados da barbearia carregados com sucesso", {
      available: true,
      barbershop,
      barbers,
    });
  } catch (err: any) {
    return dbErrorResponse(res, err, "Erro ao carregar dados da barbearia", "PUBLIC_BARBERSHOP_FAILED");
  }
}

/* ------------------------------------------------------------------------- */
/* GET /public/:slug/barbers/:barberId -> barbeiro + serviços + dias de       */
/* atendimento (usado depois que o cliente escolhe o card do barbeiro)       */
/* ------------------------------------------------------------------------- */
async function getPublicBarber(req: any, res: any) {
  const { slug, barberId } = req.params;
  if (!slug) return ApiResponse.error(res, "Slug da barbearia não informado", "MISSING_SLUG", 400);
  if (!barberId) return ApiResponse.error(res, "Barbeiro é obrigatório", "MISSING_BARBER", 400);

  try {
    const barbershopId = await getBarbershopIdBySlug(slug);
    if (!barbershopId) return ApiResponse.error(res, "Barbearia não encontrada", "BARBERSHOP_NOT_FOUND", 404);

    if (!(await isBookingAvailable(barbershopId))) {
      return ApiResponse.success(res, "Agendamento online indisponível para esta barbearia", {
        available: false,
        barber: null,
        categories: [],
        workingWeekdays: [],
      });
    }

    const barberRows: any = await db.query(
      `SELECT u.userid AS barberid, u.username AS barbername
         FROM users u
        WHERE u.userid = ? AND u.barbershopid = ? AND u.active = 1
          AND EXISTS (SELECT 1 FROM work_schedule ws WHERE ws.userid = u.userid AND ws.active = 1)
        LIMIT 1`,
      [barberId, barbershopId]
    );
    if (barberRows.length === 0) {
      return ApiResponse.error(res, "Barbeiro não encontrado", "BARBER_NOT_FOUND", 404);
    }

    const categories: any = await db.query(
    `SELECT c.categoryid, c.categorydescription, c.categoryduration,
            CASE
              WHEN b.barbershopallowpriceoverride = 1 AND cu.customvalue IS NOT NULL
                THEN cu.customvalue
              ELSE c.categoryvalue
            END AS categoryvalue
      FROM category c
      JOIN barbershop b ON b.barbershopid = c.barbershopid
      JOIN categoryuser cu ON cu.categoryid = c.categoryid
                          AND cu.barbershopid = c.barbershopid
                          AND cu.userid = ?
                          AND cu.active = 1
      WHERE c.barbershopid = ? AND c.categoryactive = 1
      ORDER BY c.categorydescription ASC`,
    [barberId, barbershopId]
  );

    // Dias da semana em que o barbeiro atende (0 = domingo ... 6 = sábado),
    // para o calendário desabilitar dias sem expediente.
    const weekdayRows: any = await db.query(
      `SELECT weekday FROM work_schedule
        WHERE barbershopid = ? AND userid = ? AND active = 1
        ORDER BY weekday`,
      [barbershopId, barberId]
    );

    return ApiResponse.success(res, "Dados do barbeiro carregados com sucesso", {
      available: true,
      barber: barberRows[0],
      categories,
      workingWeekdays: weekdayRows.map((r: any) => r.weekday),
    });
  } catch (err: any) {
    return dbErrorResponse(res, err, "Erro ao carregar dados do barbeiro", "PUBLIC_BARBER_FAILED");
  }
}

async function getPublicAvailability(req: any, res: any) {
  const { slug } = req.params;
  const date = String(req.query.date || "");
  const barberId = String(req.query.barberId || "");
  const categoryId = Number(req.query.categoryId);

  if (!slug) return ApiResponse.error(res, "Slug da barbearia não informado", "MISSING_SLUG", 400);
  if (!isValidDate(date)) return ApiResponse.error(res, "Data inválida", "INVALID_DATE", 400);
  if (!barberId) return ApiResponse.error(res, "Barbeiro é obrigatório", "MISSING_BARBER", 400);
  if (!Number.isInteger(categoryId)) return ApiResponse.error(res, "Categoria de serviço é obrigatória", "MISSING_CATEGORY", 400);

  try {
    const barbershopId = await getBarbershopIdBySlug(slug);
    if (!barbershopId) return ApiResponse.error(res, "Barbearia não encontrada", "BARBERSHOP_NOT_FOUND", 404);

    if (!(await isBookingAvailable(barbershopId))) {
      return ApiResponse.success(res, "Agendamento online indisponível para esta barbearia", {
        available: false,
        date,
        barberId,
        availableTimes: [],
      });
    }

    const category = await loadBookableCategory(barbershopId, barberId, categoryId);
    if (!category) return ApiResponse.error(res, "Serviço não encontrado para este barbeiro", "CATEGORY_NOT_FOUND", 404);

    const availableTimes = await getAvailableTimes(barbershopId, barberId, date, Number(category.categoryduration));

    return ApiResponse.success(res, "Horários disponíveis carregados com sucesso", { available: true, date, barberId, availableTimes });
  } catch (err: any) {
    return dbErrorResponse(res, err, "Erro ao buscar horários disponíveis", "AVAILABILITY_FETCH_FAILED");
  }
}

/* ------------------------------------------------------------------------- */
/* POST /public/:slug/appointments                                            */
/* body: { name, phone, cpf?, barberId, categoryId, date, time }              */
/* ------------------------------------------------------------------------- */

async function createPublicAppointment(req: any, res: any) {
  const { slug } = req.params;

  if (!slug) {
    return ApiResponse.error(
      res,
      "Slug da barbearia não informado",
      "MISSING_SLUG",
      400
    );
  }

  try {
    const { name, phone, cpf, barberId, categoryId, date, time } = req.body;

    const clientName = String(name || "").trim();
    const clientPhone = onlyDigits(phone);
    const clientCpf = isBlank(cpf) ? null : onlyDigits(cpf);

    if (!clientName) {
      return ApiResponse.error(
        res,
        "Nome do cliente é obrigatório",
        "MISSING_CLIENT_NAME",
        400
      );
    }

    if (!isValidPhone(clientPhone)) {
      return ApiResponse.error(
        res,
        "Telefone inválido",
        "INVALID_CLIENT_PHONE",
        400
      );
    }

    if (clientCpf !== null && !isValidCpf(clientCpf)) {
      return ApiResponse.error(
        res,
        "CPF inválido",
        "INVALID_CLIENT_CPF",
        400
      );
    }

    if (!barberId) {
      return ApiResponse.error(
        res,
        "Barbeiro é obrigatório",
        "MISSING_BARBER",
        400
      );
    }

    if (!Number.isInteger(Number(categoryId))) {
      return ApiResponse.error(
        res,
        "Categoria de serviço é obrigatória",
        "MISSING_CATEGORY",
        400
      );
    }

    if (!date || !isValidDate(date)) {
      return ApiResponse.error(
        res,
        "Data inválida",
        "INVALID_DATE",
        400
      );
    }

    if (!time || !isValidTime(time)) {
      return ApiResponse.error(
        res,
        "Horário inválido",
        "INVALID_TIME",
        400
      );
    }

    const barbershopId = await getBarbershopIdBySlug(slug);

    if (!barbershopId) {
      return ApiResponse.error(
        res,
        "Barbearia não encontrada",
        "BARBERSHOP_NOT_FOUND",
        404
      );
    }

    if (!(await isBookingAvailable(barbershopId))) {
      return ApiResponse.error(
        res,
        "Agendamento online indisponível para esta barbearia",
        "BOOKING_UNAVAILABLE",
        403
      );
    }

    const category = await loadBookableCategory(
      barbershopId,
      String(barberId),
      Number(categoryId)
    );

    if (!category) {
      return ApiResponse.error(
        res,
        "Serviço não encontrado para este barbeiro",
        "CATEGORY_NOT_FOUND",
        404
      );
    }

    const duration = Number(category.categoryduration);

    /* Verifica disponibilidade */
    const available = await getAvailableTimes(
      barbershopId,
      String(barberId),
      date,
      duration
    );

    if (!available.includes(time)) {
      return ApiResponse.error(
        res,
        "Este horário não está disponível",
        "TIME_NOT_AVAILABLE",
        409
      );
    }

    const requestedDateTime = `${date} ${time}:00`;

    /* Busca o cliente global pelo telefone */
    const existingClient: any = await db.query(
      `SELECT clientid, clientcpf
         FROM client
        WHERE clientphone = ?
        LIMIT 1`,
      [clientPhone]
    );

    /*
     * CPF é opcional e nunca barra o agendamento: só é gravado se estiver
     * livre (não pertence a outro cliente) e o cliente ainda não tiver CPF.
     */
    let cpfToSave: string | null = null;

    if (clientCpf) {
      const cpfOwner: any = await db.query(
        `SELECT clientid FROM client WHERE clientcpf = ? LIMIT 1`,
        [clientCpf]
      );

      if (cpfOwner.length === 0) {
        cpfToSave = clientCpf;
      }
    }

    let clientId: string;

    if (existingClient.length > 0) {
      clientId = existingClient[0].clientid;

      if (cpfToSave && !existingClient[0].clientcpf) {
        await db.query(
          `UPDATE client SET clientcpf = ? WHERE clientid = ? AND clientcpf IS NULL`,
          [cpfToSave, clientId]
        );
      }
    } else {
      clientId = randomUUID().slice(0, 30);

      const createClientResult: any = await db.query(
        `INSERT INTO client (clientid, clientname, clientphone, clientcpf)
         VALUES (?, ?, ?, ?)`,
        [clientId, clientName, clientPhone, cpfToSave]
      );

      if (createClientResult.affectedRows <= 0) {
        return ApiResponse.error(
          res,
          "Não foi possível cadastrar o cliente",
          "CLIENT_INSERT_FAILED",
          500
        );
      }
    }

    /* Limite diário: 1 agendamento por telefone/dia na barbearia */
    const existingAppointment: any = await db.query(
      `SELECT s.serviceid
         FROM service s
        WHERE s.serviceclientid = ?
          AND s.barbershopid = ?
          AND s.servicedate >= ?
          AND s.servicedate < DATE_ADD(?, INTERVAL 1 DAY)
          AND s.servicestatus != 'cancelado'
        LIMIT 1`,
      [clientId, barbershopId, date, date]
    );

    if (existingAppointment.length > 0) {
      return ApiResponse.error(
        res,
        "Este telefone já possui um agendamento para este dia",
        "CLIENT_ALREADY_BOOKED_TODAY",
        409
      );
    }

    /* Cria ou reativa o vínculo entre cliente e barbearia */
   await db.query(
    `INSERT INTO barbershopclient
      (barbershopid, clientid, active)
    VALUES (?, ?, 1)
    ON DUPLICATE KEY UPDATE
      active = 1`,
    [barbershopId, clientId]
  );

    /* Cria o agendamento */
    const serviceId = randomUUID().slice(0, 30);

    const serviceResult: any = await db.query(
      `INSERT INTO service
         (serviceid, serviceclientid, serviceuserid, servicecategoryid,
          serviceduration, servicevalue, servicedate, servicestatus, barbershopid)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'agendado', ?)`,
      [
        serviceId,
        clientId,
        barberId,
        Number(categoryId),
        duration,
        category.categoryvalue,
        requestedDateTime,
        barbershopId
      ]
    );

    if (serviceResult.affectedRows <= 0) {
      return ApiResponse.error(
        res,
        "Não foi possível criar o agendamento",
        "SERVICE_INSERT_FAILED",
        500
      );
    }

    return ApiResponse.success(
      res,
      "Agendamento realizado com sucesso",
      { serviceId, barberId, date, time },
      201
    );

  } catch (err: any) {
    if (err.code === "ER_DUP_ENTRY") {
      return ApiResponse.error(
        res,
        "Este horário não está mais disponível",
        "TIME_ALREADY_BOOKED",
        409
      );
    }

    return dbErrorResponse(
      res,
      err,
      "Erro interno ao criar agendamento",
      "CREATE_PUBLIC_APPOINTMENT_FAILED"
    );
  }
}


export { getPublicBarbershop, getPublicBarber, getPublicAvailability, createPublicAppointment };