'use strict';

// Ajustes de conciliación ya ejecutados (ver ajusteConciliacion.js): uno por
// comprobante + movimiento + moneda, para no repetir un débito o crédito si el mismo
// archivo de excepciones se vuelve a subir.

const { formatLocal } = require('./dateUtil');

const db = () => require('./mariadbClient');

// claves: "comprobante|movcod|moneda". Devuelve las que ya tienen ajuste.
async function ajustesHechos(rootDir, claves) {
  const pares = [...new Set(claves || [])].map((k) => k.split('|')).filter((p) => p.length === 3);
  if (pares.length === 0) return [];
  const hechas = [];
  for (let i = 0; i < pares.length; i += 500) {
    const lote = pares.slice(i, i + 500);
    const filas = await db().query(
      rootDir,
      `SELECT comprobante, movcod, moneda FROM ajustes_conciliacion WHERE ${lote.map(() => '(comprobante = ? AND movcod = ? AND moneda = ?)').join(' OR ')}`,
      lote.flat()
    );
    hechas.push(...filas.map((f) => `${f.comprobante}|${f.movcod}|${f.moneda}`));
  }
  return hechas;
}

// Con la contraparte (contraparte_descripcion / contraparte_cuit). Si la tabla todavía no
// tiene esas columnas (falta el ALTER), se registra igual sin ellas: el registro es lo que
// evita repetir el ajuste y no puede fallar por esto.
let conContraparte = true;
async function registrarAjuste(rootDir, r, usuario) {
  const base = [r.comprobante, r.movcod, r.moneda, r.cuenta, r.importe, r.fecha, r.sistcod, r.trancod, String(r.tipoExcepcion || '').slice(0, 120), String(r.titular || '').slice(0, 255), String(r.cuit || '').slice(0, 20), r.idMensaje, usuario, formatLocal()];
  const columnas = 'comprobante, movcod, moneda, cuenta, importe, fecha_operacion, sistcod, trancod, tipo_excepcion, titular, cuit, id_mensaje, ejecutado_por, ejecutado_en';
  if (conContraparte) {
    try {
      await db().query(
        rootDir,
        `INSERT INTO ajustes_conciliacion (${columnas}, contraparte_descripcion, contraparte_cuit)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE id = id`,
        [...base, String(r.contraparteNombre || '').slice(0, 255), String(r.contraparteCuit || '').slice(0, 20)]
      );
      return;
    } catch (err) {
      if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
      conContraparte = false;
    }
  }
  await db().query(
    rootDir,
    `INSERT INTO ajustes_conciliacion (${columnas})
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE id = id`,
    base
  );
}

module.exports = { ajustesHechos, registrarAjuste };
