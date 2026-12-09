'use strict';

// Alta de Plazo Fijos - File: antes de procesar el archivo se buscan los débitos
// pendientes de IBS (tgl_deb_pendientes) de las Cajas de Ahorro en pesos (sistcod 5,
// moncod 0). Se cargan en una tabla TEMPORAL de MariaDB junto con las Cajas de Ahorro
// del archivo, se cruzan ahí y, al terminar de comparar el archivo completo, las
// tablas se eliminan (DROP en el finally; además una tabla TEMPORARY desaparece sola
// al cerrar la conexión). Las filas cuya Caja de Ahorro tiene débitos pendientes no se
// procesan (ver runFlowFromCsv en wwwroot/app.js). Importes en centavos.

const { centavos, parseFechaHora } = require('./transfCaCc/util');

const db = () => require('./mariadbClient');

// Una sola consulta a Sybase: todos los débitos pendientes de Caja de Ahorro en pesos.
const QUERY = `select b.cuecod, a.movcod, descdet, b.comnro, b.importedeb, b.fecorigen
From Banksys..tgl_deb_pendientes b
inner join Banksys..tgt_transaccion a on b.paiscod = a.paiscod and
b.bcocod = a.bcocod and
b.sistcod = a.sistcod and
b.trancod = a.trancod
left outer join Banksys..tdoc_mensages m on b.nromen = m.nromen
Where
b.paiscod = 54 and
b.bcocod = 312 and
b.succod = 1 and
a.tipofunc in (0,1) and
b.sistcod = 5 and
b.moncod = 0
order by b.cuecod, b.fecorigen`;

const TABLA_PENDIENTES = 'pf_deb_pendientes_tmp';
const TABLA_CUENTAS = 'pf_cuentas_archivo_tmp';

const txt = (v) => String(v == null ? '' : v).trim();
const entero = (v) => {
  const s = txt(v).replace(/\.0+$/, '');
  return /^-?\d+$/.test(s) ? String(parseInt(s, 10)) : s;
};

function leerFilas(rows) {
  return (rows || []).map((r) => ({
    cuecod: entero(r.cuecod),
    movcod: entero(r.movcod),
    comprobante: entero(r.comnro),
    importe: Math.abs(centavos(txt(r.importedeb).replace(',', '.')) || 0),
    fechaOrigen: (parseFechaHora(txt(r.fecorigen)) || {}).fecha || '',
    descripcion: txt(r.descdet).replace(/\s+/g, ' ').slice(0, 255),
  })).filter((p) => /^\d+$/.test(p.cuecod));
}

// cuentas: códigos de Caja de Ahorro (cuecod, sistcod 5) del archivo. Devuelve, por
// cada cuenta del archivo que tiene débitos pendientes, la cantidad, el importe total
// y el detalle.
async function comparar({ rootDir, querySybase, cuentas, obtenerConexion }) {
  const lista = [...new Set((cuentas || []).map(entero).filter((c) => /^\d+$/.test(c)))];
  const pendientes = leerFilas(await querySybase(QUERY));
  const porCuenta = {};
  if (lista.length === 0) return { porCuenta, pendientesSybase: pendientes.length, cuentasArchivo: 0 };

  const conn = await (obtenerConexion ? obtenerConexion() : db().getPool(rootDir).getConnection());
  try {
    await conn.query(`DROP TEMPORARY TABLE IF EXISTS ${TABLA_PENDIENTES}`);
    await conn.query(`DROP TEMPORARY TABLE IF EXISTS ${TABLA_CUENTAS}`);
    await conn.query(`CREATE TEMPORARY TABLE ${TABLA_PENDIENTES} (
      cuecod VARCHAR(20) NOT NULL, movcod VARCHAR(10) NOT NULL DEFAULT '', comprobante VARCHAR(30) NOT NULL DEFAULT '',
      importe BIGINT NOT NULL DEFAULT 0, fecha_origen VARCHAR(10) NOT NULL DEFAULT '', descripcion VARCHAR(255) NOT NULL DEFAULT '',
      KEY (cuecod))`);
    await conn.query(`CREATE TEMPORARY TABLE ${TABLA_CUENTAS} (cuecod VARCHAR(20) NOT NULL, PRIMARY KEY (cuecod))`);
    for (let i = 0; i < pendientes.length; i += 500) {
      const lote = pendientes.slice(i, i + 500).map((p) => [p.cuecod, p.movcod, p.comprobante, p.importe, p.fechaOrigen, p.descripcion]);
      await conn.query(`INSERT INTO ${TABLA_PENDIENTES} (cuecod, movcod, comprobante, importe, fecha_origen, descripcion) VALUES ?`, [lote]);
    }
    for (let i = 0; i < lista.length; i += 500) {
      await conn.query(`INSERT INTO ${TABLA_CUENTAS} (cuecod) VALUES ?`, [lista.slice(i, i + 500).map((c) => [c])]);
    }
    const [filas] = await conn.query(
      `SELECT p.cuecod, p.movcod, p.comprobante, p.importe, p.fecha_origen, p.descripcion
       FROM ${TABLA_PENDIENTES} p JOIN ${TABLA_CUENTAS} c ON c.cuecod = p.cuecod
       ORDER BY p.cuecod, p.fecha_origen`
    );
    for (const f of filas) {
      const k = String(f.cuecod);
      if (!porCuenta[k]) porCuenta[k] = { n: 0, importe: 0, detalle: [] };
      porCuenta[k].n++;
      porCuenta[k].importe += Number(f.importe) || 0;
      porCuenta[k].detalle.push({ movcod: f.movcod, comprobante: f.comprobante, importe: Number(f.importe) || 0, fechaOrigen: f.fecha_origen, descripcion: f.descripcion });
    }
  } finally {
    // Terminada la comparación del archivo completo, las tablas se eliminan.
    try {
      await conn.query(`DROP TEMPORARY TABLE IF EXISTS ${TABLA_PENDIENTES}`);
      await conn.query(`DROP TEMPORARY TABLE IF EXISTS ${TABLA_CUENTAS}`);
    } finally {
      conn.release();
    }
  }
  return { porCuenta, pendientesSybase: pendientes.length, cuentasArchivo: lista.length };
}

module.exports = { QUERY, TABLA_PENDIENTES, TABLA_CUENTAS, leerFilas, comparar };
