import db from "../dbConfig/db";
import { randomUUID } from "crypto";
import ApiResponse from "../Utils/apiResponse";

const TIMEBOX_MINUTES = 30;
const OPENING_HOUR = 8;
const CLOSING_HOUR = 18;

function generateTimeBoxes(): string[] {
  const times: string[] = [];

  for (let hour = OPENING_HOUR; hour < CLOSING_HOUR; hour++) {
    for (let minute = 0; minute < 60; minute += TIMEBOX_MINUTES) {
      times.push(
        `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`
      );
    }
  }

  return times;
}

function validatePhone(phone: string): boolean {
  const digits = phone.replace(/\D/g, "");

  return digits.length >= 10 && digits.length <= 11;
}

function validateDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return false;
  }

  const parsed = new Date(`${date}T00:00:00`);

  return !isNaN(parsed.getTime());
}

function validateTime(time: string): boolean {
  if (!/^\d{2}:\d{2}$/.test(time)) {
    return false;
  }

  const [hour, minute] = time.split(":").map(Number);

  return (
    hour >= 0 &&
    hour <= 23 &&
    minute >= 0 &&
    minute <= 59
  );
}


async function getBarbershopIdBySlug(
  slug: string
): Promise<string | null> {
  const rows: any = await db.query(
    `
    SELECT barbershopid
    FROM barbershop
    WHERE barbershopslug = ?
    LIMIT 1
    `,
    [slug]
  );

  if (rows.length === 0) {
    return null;
  }

  return rows[0].barbershopid;
}


async function getPublicBarbershop(req: any, res: any) {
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
    const barbershopRows: any = await db.query(
      `
      SELECT
        barbershopid,
        barbershopname,
        barbershopslug
      FROM barbershop
      WHERE barbershopslug = ?
      LIMIT 1
      `,
      [slug]
    );

    if (barbershopRows.length === 0) {
      return ApiResponse.error(
        res,
        "Barbearia não encontrada",
        "BARBERSHOP_NOT_FOUND",
        404
      );
    }

    const barbershop = barbershopRows[0];

    const categories: any = await db.query(
      `
      SELECT
        categoryid,
        categorydescription,
        categoryvalue
      FROM category
      WHERE barbershopid = ?
      ORDER BY categorydescription ASC
      `,
      [barbershop.barbershopid]
    );

    return ApiResponse.success(
      res,
      "Dados da barbearia carregados com sucesso",
      {
        barbershop,
        categories,
      }
    );
  } catch (err: any) {
    console.error(
      "Error fetching public barbershop:",
      err
    );

    if (
      err.code === "ECONNREFUSED" ||
      err.code === "ER_CON_COUNT_ERROR"
    ) {
      return ApiResponse.error(
        res,
        "Erro de conexão com o banco de dados",
        "DB_CONNECTION_ERROR",
        500
      );
    }

    return ApiResponse.error(
      res,
      "Erro ao carregar dados da barbearia",
      "PUBLIC_BARBERSHOP_FAILED",
      500
    );
  }
}

async function getPublicAvailability(req: any, res: any) {
  const { slug } = req.params;
  const date = String(req.query.date || "");

  if (!slug) {
    return ApiResponse.error(
      res,
      "Slug da barbearia não informado",
      "MISSING_SLUG",
      400
    );
  }

  if (!date || !validateDate(date)) {
    return ApiResponse.error(
      res,
      "Data inválida",
      "INVALID_DATE",
      400
    );
  }

  try {
    const barbershopId = await getBarbershopIdBySlug(slug);

    if (!barbershopId) {
      return ApiResponse.error(
        res,
        "Barbearia não encontrada",
        "BARBERSHOP_NOT_FOUND",
        404
      );
    }

    const rows: any = await db.query(
      `
      SELECT servicedate
      FROM service
      WHERE barbershopid = ?
        AND DATE(servicedate) = ?
        AND servicestatus != 'cancelado'
      ORDER BY servicedate ASC
      `,
      [barbershopId, date]
    );

    const bookedTimes = new Set<string>();

    for (const row of rows) {
      const serviceDate = new Date(row.servicedate);

      const hour = String(serviceDate.getHours()).padStart(2, "0");
      const minute = String(serviceDate.getMinutes()).padStart(2, "0");

      bookedTimes.add(`${hour}:${minute}`);
    }

    const availableTimes = generateTimeBoxes().filter(
      (time) => !bookedTimes.has(time)
    );

    return ApiResponse.success(
      res,
      "Horários disponíveis carregados com sucesso",
      {
        date,
        availableTimes,
      }
    );
  } catch (err: any) {
    console.error(
      "Error fetching public availability:",
      err
    );

    if (
      err.code === "ECONNREFUSED" ||
      err.code === "ER_CON_COUNT_ERROR"
    ) {
      return ApiResponse.error(
        res,
        "Erro de conexão com o banco de dados",
        "DB_CONNECTION_ERROR",
        500
      );
    }

    return ApiResponse.error(
      res,
      "Erro ao buscar horários disponíveis",
      "AVAILABILITY_FETCH_FAILED",
      500
    );
  }
}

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
    const {
      name,
      phone,
      categoryId,
      date,
      time,
    } = req.body;

    const clientName = String(name || "").trim();
    const clientPhone = String(phone || "").replace(/\D/g, "");

    if (!clientName) {
      return ApiResponse.error(
        res,
        "Nome do cliente é obrigatório",
        "MISSING_CLIENT_NAME",
        400
      );
    }

    if (!validatePhone(clientPhone)) {
      return ApiResponse.error(
        res,
        "Telefone inválido",
        "INVALID_CLIENT_PHONE",
        400
      );
    }

    if (!categoryId) {
      return ApiResponse.error(
        res,
        "Categoria de serviço é obrigatória",
        "MISSING_CATEGORY",
        400
      );
    }

    if (!date || !validateDate(date)) {
      return ApiResponse.error(
        res,
        "Data inválida",
        "INVALID_DATE",
        400
      );
    }

    if (!time || !validateTime(time)) {
      return ApiResponse.error(
        res,
        "Horário inválido",
        "INVALID_TIME",
        400
      );
    }

    if (!generateTimeBoxes().includes(time)) {
      return ApiResponse.error(
        res,
        "Horário inválido para agendamento",
        "INVALID_TIMEBOX",
        400
      );
    }

    /*
     * =========================
     * BARBEARIA
     * =========================
     */

    const barbershopId = await getBarbershopIdBySlug(slug);

    if (!barbershopId) {
      return ApiResponse.error(
        res,
        "Barbearia não encontrada",
        "BARBERSHOP_NOT_FOUND",
        404
      );
    }

    /*
     * =========================
     * CATEGORIA
     * =========================
     */

    const categoryRows: any = await db.query(
      `
      SELECT
        categoryid,
        categorydescription,
        categoryvalue
      FROM category
      WHERE categoryid = ?
        AND barbershopid = ?
      LIMIT 1
      `,
      [categoryId, barbershopId]
    );

    if (categoryRows.length === 0) {
      return ApiResponse.error(
        res,
        "Serviço não encontrado",
        "CATEGORY_NOT_FOUND",
        404
      );
    }

    /*
     * =========================
     * HORÁRIO
     * =========================
     */

    const requestedDateTime = `${date} ${time}:00`;

    const bookedRows: any = await db.query(
      `
      SELECT serviceid
      FROM service
      WHERE barbershopid = ?
        AND servicedate = ?
        AND servicestatus != 'cancelado'
      LIMIT 1
      `,
      [barbershopId, requestedDateTime]
    );

    if (bookedRows.length > 0) {
      return ApiResponse.error(
        res,
        "Este horário não está mais disponível",
        "TIME_ALREADY_BOOKED",
        409
      );
    }

    /*
     * =========================
     * LIMITE DIÁRIO DO CLIENTE
     * =========================
     */

    const existingAppointment: any = await db.query(
      `
      SELECT s.serviceid
      FROM service s
      INNER JOIN client c
        ON c.clientid = s.serviceclientid
      WHERE c.clientphone = ?
        AND c.barbershopid = ?
        AND DATE(s.servicedate) = ?
        AND s.servicestatus != 'cancelado'
      LIMIT 1
      `,
      [clientPhone, barbershopId, date]
    );

    if (existingAppointment.length > 0) {
      return ApiResponse.error(
        res,
        "Este telefone já possui um agendamento para este dia",
        "CLIENT_ALREADY_BOOKED_TODAY",
        409
      );
    }

    /*
     * =========================
     * CLIENTE
     * =========================
     */

    const existingClient: any = await db.query(
      `
      SELECT clientid
      FROM client
      WHERE clientphone = ?
        AND barbershopid = ?
      LIMIT 1
      `,
      [clientPhone, barbershopId]
    );

    let clientId: string;

    if (existingClient.length > 0) {
      clientId = existingClient[0].clientid;
    } else {
      clientId = randomUUID().slice(0, 30);

      const createClientResult: any = await db.query(
        `
        INSERT INTO client (
          clientid,
          clientname,
          clientphone,
          barbershopid
        )
        VALUES (?, ?, ?, ?)
        `,
        [
          clientId,
          clientName,
          clientPhone,
          barbershopId,
        ]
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

    /*
     * =========================
     * AGENDAMENTO
     * =========================
     */

    const serviceId = randomUUID().slice(0, 30);

    const serviceResult: any = await db.query(
      `
      INSERT INTO service (
        serviceid,
        serviceclientid,
        servicecategoryid,
        servicedate,
        servicestatus,
        barbershopid
      )
      VALUES (?, ?, ?, ?, ?, ?)
      `,
      [
        serviceId,
        clientId,
        Number(categoryId),
        requestedDateTime,
        "agendado",
        barbershopId,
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
      {
        serviceId,
        date,
        time,
      },
      201
    );
  } catch (err: any) {
    console.error(
      "Error creating public appointment:",
      err
    );

    if (
      err.code === "ECONNREFUSED" ||
      err.code === "ER_CON_COUNT_ERROR"
    ) {
      return ApiResponse.error(
        res,
        "Erro de conexão com o banco de dados",
        "DB_CONNECTION_ERROR",
        500
      );
    }

    if (err.code === "ER_DUP_ENTRY") {
      return ApiResponse.error(
        res,
        "Este agendamento já existe",
        "DUPLICATE_APPOINTMENT",
        409
      );
    }

    return ApiResponse.error(
      res,
      "Erro interno ao criar agendamento",
      "CREATE_PUBLIC_APPOINTMENT_FAILED",
      500
    );
  }
}

export {
  getPublicBarbershop,
  getPublicAvailability,
  createPublicAppointment,
};