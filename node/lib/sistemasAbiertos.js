'use strict';

// Estado de los sistemas 3 (Cuenta Corriente), 4 (Plazo Fijo) y 5 (Caja de Ahorro)
// en tgl_fechaproceso de Sybase (sucursal 1): abierto = estado 10, y los tres con la
// misma fecha de proceso. Se controla antes del alta de plazos fijos (GET
// /api/sistemas-abiertos en server.js).

const SISTEMAS = { 3: 'Cuenta Corriente', 4: 'Plazo Fijo', 5: 'Caja de Ahorro' };
const QUERY =
  'SELECT sistcod, estado, CONVERT(CHAR(10), fecproceso, 103) AS fecproceso FROM tgl_fechaproceso WHERE sistcod IN (3, 4, 5) AND succod = 1';

function evaluar(rows) {
  const sistemas = Object.keys(SISTEMAS).map((cod) => {
    const fila = (rows || []).find((row) => String(parseInt(row.sistcod, 10)) === cod);
    const estado = fila ? String(parseInt(fila.estado, 10)) : '';
    return { sistcod: Number(cod), nombre: SISTEMAS[cod], estado, fecproceso: fila ? String(fila.fecproceso || '').trim() : '', abierto: estado === '10' };
  });
  const cerrados = sistemas.filter((x) => !x.abierto);
  const fechas = [...new Set(sistemas.map((x) => x.fecproceso))];
  let motivo = '';
  if (cerrados.length > 0) {
    motivo = `Los sistemas no están abiertos en Sybase: ${cerrados.map((x) => `${x.sistcod} ${x.nombre} (${x.estado ? `estado ${x.estado}` : 'sin registro en tgl_fechaproceso'})`).join(', ')}.`;
  } else if (fechas.length !== 1) {
    motivo = `Las fechas de proceso de los sistemas 3/4/5 no coinciden entre sí (${sistemas.map((x) => `${x.sistcod}: ${x.fecproceso}`).join(', ')}).`;
  }
  return { abiertos: !motivo, motivo, fechaProceso: motivo ? '' : fechas[0], sistemas };
}

async function consultar(querySybase) {
  return evaluar(await querySybase(QUERY));
}

module.exports = { QUERY, SISTEMAS, evaluar, consultar };
