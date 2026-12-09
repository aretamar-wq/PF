'use strict';

// Registro de operaciones (cuit + numeroComprobante) que ya se ejecutaron con
// éxito, para poder bloquear una fila que intente repetir la misma operación
// antes de llamar a ningún endpoint del banco. En MariaDB (tabla
// "operaciones_procesadas") — reemplaza logs/processed-operations.json (ver
// deploy/mariadb-schema.sql y "Base de datos (MariaDB)" en el README).
//
// A diferencia del archivo JSON (que se leía entero para buscar duplicados),
// findDuplicateOperations arma una sola consulta con el índice único
// (cuit, numero_comprobante) en vez de traer toda la tabla — más elemento
// pensado a futuro también para cuando la tabla crezca mucho.

const { formatLocal, formatDateOnlyDMY } = require('./dateUtil');
const db = require('./mariadbClient');

function mapOperationRow(row) {
  return {
    cuit: row.cuit,
    numeroComprobante: row.numero_comprobante,
    idMensaje: row.id_mensaje,
    cajaAhorro: row.caja_ahorro,
    importeNeto: row.importe_neto,
    fechaVencimiento: row.fecha_vencimiento,
    tipoCircuito: row.tipo_circuito,
    pfPagado: !!row.pf_pagado,
    apellidoNombre: row.apellido_nombre,
    monto: row.monto,
    plazo: row.plazo,
    operacion: row.operacion,
    tna: row.tna,
    processedAt: row.processed_at,
    processedBy: row.processed_by,
  };
}

async function findDuplicateOperations(rootDir, operations) {
  if (!operations || operations.length === 0) return [];

  // Un solo WHERE con pares (cuit, numero_comprobante) — igual que antes se
  // armaba un Map en memoria con todo el archivo, pero delegando la
  // búsqueda a la base en vez de traer todas las filas.
  const conditions = operations.map(() => '(cuit = ? AND numero_comprobante = ?)').join(' OR ');
  const params = [];
  for (const op of operations) {
    params.push(String(op.cuit), String(op.numeroComprobante));
  }

  // SELECT *: trae también el resultado del alta original (operación, vencimiento,
  // importe neto, TNA, TEM...) para informarlo en el archivo de salida cuando la fila
  // se repite. tem/monto_capital/monto_interes/otros pueden no existir en una base
  // sin el ALTER (ver deploy/mariadb-schema.sql): quedan vacíos.
  const rows = await db.query(
    rootDir,
    `SELECT * FROM operaciones_procesadas
     WHERE ${conditions}`,
    params
  );

  const txt = (v) => (v == null ? '' : String(v));
  return rows.map((row) => ({
    cuit: row.cuit,
    numeroComprobante: row.numero_comprobante,
    processedAt: row.processed_at,
    processedBy: row.processed_by,
    idMensaje: txt(row.id_mensaje),
    apellidoNombre: txt(row.apellido_nombre),
    monto: txt(row.monto),
    operacion: txt(row.operacion),
    fechaVencimiento: txt(row.fecha_vencimiento),
    importeNeto: txt(row.importe_neto),
    tna: txt(row.tna),
    tem: txt(row.tem),
    montoCapital: txt(row.monto_capital),
    montoInteres: txt(row.monto_interes),
    otros: txt(row.otros),
  }));
}

// Columnas con el detalle del alta (tem, monto_capital, monto_interes, otros), para
// poder informar el resultado original de una fila repetida. Si la base todavía no
// tiene esas columnas (falta el ALTER), se registra igual sin ellas: el antiduplicado
// no puede fallar por esto.
let conDetalleAlta = true;
async function insertarOperacion(connection, op, now, username) {
  const base = [
    String(op.cuit), String(op.numeroComprobante), String(op.idMensaje),
    String(op.cajaAhorro || ''), String(op.importeNeto || ''), String(op.fechaVencimiento || ''), String(op.tipoCircuito || ''),
    op.pfPagado ? 1 : 0, String(op.apellidoNombre || ''), String(op.monto || ''), String(op.plazo || ''),
    String(op.operacion || ''), String(op.tna || ''), now, username,
  ];
  const columnas = `cuit, numero_comprobante, id_mensaje,
           caja_ahorro, importe_neto, fecha_vencimiento, tipo_circuito, pf_pagado,
           apellido_nombre, monto, plazo, operacion, tna, processed_at, processed_by`;
  if (conDetalleAlta) {
    try {
      await connection.query(
        `INSERT INTO operaciones_procesadas (${columnas}, tem, monto_capital, monto_interes, otros)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE id = id`,
        [...base, String(op.tem == null ? '' : op.tem), String(op.montoCapital == null ? '' : op.montoCapital), String(op.montoInteres == null ? '' : op.montoInteres), String(op.otros || '')]
      );
      return;
    } catch (err) {
      if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
      conDetalleAlta = false;
    }
  }
  // ON DUPLICATE KEY UPDATE como no-op (id = id): la UNIQUE KEY (cuit,
  // numero_comprobante) evita una fila duplicada si esta misma operación ya se
  // había registrado antes (ej. una carrera entre dos corridas).
  await connection.query(
    `INSERT INTO operaciones_procesadas (${columnas})
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE id = id`,
    base
  );
}

async function addProcessedOperations(rootDir, operations, username) {
  if (!operations || operations.length === 0) return;

  const now = formatLocal();
  const pool = db.getPool(rootDir);
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    for (const op of operations) {
      // ON DUPLICATE KEY UPDATE como no-op (id = id): la UNIQUE KEY
      // (cuit, numero_comprobante) evita una fila duplicada si esta misma
      // operación ya se había registrado antes (ej. una carrera entre dos
      // corridas), sin tirar un error de constraint — mismo espíritu que
      // antes, donde simplemente se agregaba al array sin chequear si ya
      // estaba (la deduplicación real la hacía findDuplicateOperations
      // ANTES de llegar acá, bloqueando la fila).
      await insertarOperacion(connection, op, now, username);
    }
    await connection.commit();
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
}

async function getProcessedOperations(rootDir) {
  const rows = await db.query(rootDir, 'SELECT * FROM operaciones_procesadas ORDER BY id');
  return rows.map(mapOperationRow);
}

// Plazos fijos a pagar hoy (flow "Pago de Plazo Fijos"): vencimiento = hoy y
// todavía no pagados, sin filtrar por tipo_circuito — trae tanto los de
// circuito='0' (a los que sí se les va a hacer débito/crédito real, ver
// confirmarPagoPlazoFijos en wwwroot/app.js) como los de circuito='1' (solo
// alta, sin movimiento bancario acá: se listan igual, a título informativo,
// para que el archivo de salida del día quede completo con los dos
// circuitos). fecha_vencimiento es texto libre tal como lo devuelve el
// banco (dd/MM/yyyy, ver formatDateOnlyDMY en dateUtil.js) — se compara por
// igualdad exacta de string, no como fecha.
async function findOperationsToPay(rootDir, today = formatDateOnlyDMY()) {
  const rows = await db.query(
    rootDir,
    `SELECT * FROM operaciones_procesadas
     WHERE fecha_vencimiento = ? AND pf_pagado = 0
     ORDER BY id`,
    [today]
  );
  return rows.map(mapOperationRow);
}

// Marca pf_pagado = 1 para cada (cuit, numero_comprobante) de la lista —
// llamado por el flow "Pago de Plazo Fijos" solo para las operaciones cuyo
// débito en Caja de Ahorro Y crédito en Cuenta Corriente salieron bien
// (ver runPagoPlazoFijos en wwwroot/app.js). Mismo patrón transaccional que
// addProcessedOperations: si una fila falla, se revierten todas — no tiene
// sentido dejar la lista de pagos a medio marcar.
async function markOperationsPaid(rootDir, operations, username) {
  if (!operations || operations.length === 0) return;

  const now = formatLocal();
  const pool = db.getPool(rootDir);
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    for (const op of operations) {
      await connection.query(
        `UPDATE operaciones_procesadas SET pf_pagado = 1 WHERE cuit = ? AND numero_comprobante = ?`,
        [String(op.cuit), String(op.numeroComprobante)]
      );
      // Se llama 2 veces por pago (fila por fila y de nuevo al final del
      // archivo): COALESCE/IF conservan los datos del primer llamado, que es
      // cuándo se pagó de verdad. En un UPDATE aparte del de pf_pagado: si
      // falta correr la migración de estas columnas, el pago igual queda
      // marcado (lo que evita pagarlo de nuevo) — solo se pierde el dato
      // para la conciliación.
      try {
        await connection.query(
          `UPDATE operaciones_procesadas SET
             pf_pagado_en = COALESCE(pf_pagado_en, ?),
             pf_pagado_por = IF(pf_pagado_por = '', ?, pf_pagado_por),
             pf_pago_id_mensaje = IF(pf_pago_id_mensaje = '', ?, pf_pago_id_mensaje)
           WHERE cuit = ? AND numero_comprobante = ?`,
          [now, String(username || ''), String(op.idMensaje || ''), String(op.cuit), String(op.numeroComprobante)]
        );
      } catch (err) {
        if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
      }
    }
    await connection.commit();
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
}

// Para el archivo de conciliación diaria de plazos fijos (ver
// handleConciliacionGet en server.js): las altas registradas en un día
// (fecha local yyyy-MM-dd de processed_at). Solo hay altas exitosas acá — las
// fallidas salen de los archivos de error de cada corrida.
async function getAltasDelDia(rootDir, fecha) {
  return db.query(
    rootDir,
    `SELECT processed_at, processed_by, cuit, apellido_nombre, numero_comprobante, id_mensaje,
            tipo_circuito, caja_ahorro, monto, plazo, operacion, importe_neto, tna, fecha_vencimiento
     FROM operaciones_procesadas
     WHERE DATE(processed_at) = ?
     ORDER BY processed_at, id`,
    [fecha]
  );
}

// Para la conciliación con IBS de pagos de plazo fijo: TODAS las operaciones
// que vencen en una fecha de proceso (dd/mm/yyyy, el mismo texto que guarda
// fecha_vencimiento, ver findOperationsToPay), pagadas o no — hace falta ver
// también las no pagadas para detectar un pago hecho en IBS que ApiCore no
// marcó. Usa el índice (fecha_vencimiento, tipo_circuito, pf_pagado).
async function getOperacionesPorVencimiento(rootDir, fechaDMY) {
  return db.query(
    rootDir,
    `SELECT cuit, apellido_nombre, numero_comprobante, operacion, tipo_circuito,
            caja_ahorro, importe_neto, pf_pagado
     FROM operaciones_procesadas
     WHERE fecha_vencimiento = ?
     ORDER BY CAST(numero_comprobante AS UNSIGNED), id`,
    [fechaDMY]
  );
}

// Para el archivo de conciliación diaria de pagos de plazo fijo: los
// marcados como pagados ese día (fecha local yyyy-MM-dd de pf_pagado_en).
async function getPagosDelDia(rootDir, fecha) {
  return db.query(
    rootDir,
    `SELECT pf_pagado_en, pf_pagado_por, pf_pago_id_mensaje, cuit, apellido_nombre, numero_comprobante,
            operacion, tipo_circuito, importe_neto, caja_ahorro, fecha_vencimiento
     FROM operaciones_procesadas
     WHERE pf_pagado = 1 AND DATE(pf_pagado_en) = ?
     ORDER BY pf_pagado_en, id`,
    [fecha]
  );
}

module.exports = {
  getProcessedOperations,
  findDuplicateOperations,
  addProcessedOperations,
  findOperationsToPay,
  markOperationsPaid,
  getAltasDelDia,
  getPagosDelDia,
  getOperacionesPorVencimiento,
};
