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

async function registrarAjuste(rootDir, r, usuario) {
  await db().query(
    rootDir,
    `INSERT INTO ajustes_conciliacion (comprobante, movcod, moneda, cuenta, importe, fecha_operacion, sistcod, trancod, tipo_excepcion, titular, cuit, id_mensaje, ejecutado_por, ejecutado_en)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE id = id`,
    [r.comprobante, r.movcod, r.moneda, r.cuenta, r.importe, r.fecha, r.sistcod, r.trancod, String(r.tipoExcepcion || '').slice(0, 120), String(r.titular || '').slice(0, 255), String(r.cuit || '').slice(0, 20), r.idMensaje, usuario, formatLocal()]
  );
}

module.exports = { ajustesHechos, registrarAjuste };
