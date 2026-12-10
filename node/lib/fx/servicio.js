'use strict';

// Capa de datos de la Conciliación FX: consultas de IBS (movimientos 25001-25012 y
// débitos pendientes), órdenes de BankService FX de la base (nunca del archivo),
// búsqueda de movimientos imputados después, historia por día y carga de los CSV.

const config = require('./config');
const ibs = require('../transfCaCc/ibs');
const bankservice = require('./bankservice');
const { conciliar, diaHabilAnterior, diaHabilSiguiente } = require('./conciliar');
const calculo = require('../../../wwwroot/fx-calculo');
const { aDiaHabil, agregarSaldos } = require('../transfCaCc/servicio');

const db = () => require('../mariadbClient');

function sumarDias(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const aaaammdd = (iso) => iso.replace(/-/g, '');

// Movimientos posteriores de comprobantes puntuales (las dos monedas), desde una fecha hasta mañana.
function consultaPosteriores(desde, hasta, comprobantes) {
  if (comprobantes.some((c) => !/^\d{1,15}$/.test(String(c)))) throw new Error('Comprobantes inválidos.');
  return `select a.usrident, a.sistcod, a.moncod, a.cuecod,
       convert(varchar, a.fecmov, 103) 'Fecha_Mov', a.comnro, a.movcod,
       b.signo, b.accimp, b.signo * b.accimp 'Importe'
from tgl_movimientos a, tgl_movimientos_aper b
where a.fecmov >= '${aaaammdd(desde)}' and a.fecmov < '${aaaammdd(hasta)}'
  and a.comnro in (${comprobantes.join(',')})
  and a.concod = ' '
  and a.fecreal = b.fecreal and a.tercod = b.tercod and b.funcod = 1
  and a.movcod in (${config.movimientos.join(', ')})
order by a.comnro`;
}

// Cuentas del cliente por CUIT y moneda (Caja de Ahorro, tcl_VinculoCli_Cue): para
// las excepciones de una moneda cuya cuenta no sale de los movimientos de la orden
// (por ejemplo, falta el crédito en USD y la orden no tiene ningún movimiento en
// dólares). Una sola consulta para todos los CUIT.
function consultaCuentasPorCuit(cuits) {
  if (cuits.some((c) => !/^\d{1,15}$/.test(c))) throw new Error('CUIT inválido.');
  return `select c.cuecod, c.moncod, convert(varchar(20), c.nrodoc) 'nrodoc'
from Banksys..tcl_VinculoCli_Cue c
where c.paiscod = 54 and c.bcocod = 312 and c.sistcod = 5 and c.moncod in (${Object.values(config.monedas).join(', ')})
  and convert(varchar(20), c.nrodoc) in (${cuits.map((c) => `'${c}'`).join(', ')})
order by c.nrodoc, c.moncod, c.cuecod`;
}

const movsCliente = new Set(config.lados.flatMap((l) => l.movs.filter((m) => m.titular === 'cliente').map((m) => m.cod)));

async function completarCuentas(querySybase, excepciones, avisos) {
  const sinCuenta = excepciones.filter((e) => !e.cuenta && /^\d+$/.test(String(e.cuit || '')) && config.monedas[e.moneda] != null && ['Faltan movimientos en IBS', 'COMPLETED sin registro en IBS', 'Falta el débito 25034 o el crédito 25035'].includes(e.tipo) && (movsCliente.has(e.movcod) || String(e.lado).startsWith('EXTRA_')));
  if (sinCuenta.length === 0) return;
  try {
    const cuentas = new Map();
    for (const f of await querySybase(consultaCuentasPorCuit([...new Set(sinCuenta.map((e) => String(e.cuit)))]))) {
      const clave = `${String(f.nrodoc).trim().replace(/\.0+$/, '')}|${String(parseInt(f.moncod, 10))}`;
      const cuenta = String(parseInt(f.cuecod, 10));
      if (!cuentas.has(clave)) cuentas.set(clave, []);
      if (!cuentas.get(clave).includes(cuenta)) cuentas.get(clave).push(cuenta);
    }
    for (const e of sinCuenta) {
      const lista = cuentas.get(`${e.cuit}|${config.monedas[e.moneda]}`);
      if (lista) e.cuenta = lista.join(' / ');
    }
  } catch (err) {
    avisos.push(`No se pudieron buscar en IBS las cuentas en pesos y dólares de los clientes: ${err.message}`);
  }
}

async function ultimaCarga(rootDir) {
  const [c] = await db().query(rootDir, 'SELECT id, nombre, cargado_en, cargado_por FROM fx_cargas ORDER BY id DESC LIMIT 1');
  const [m] = await db().query(rootDir, 'SELECT MAX(fecha_operacion) AS corte FROM fx_ordenes');
  return c ? { ...c, corte: (m && m.corte) || '' } : null;
}

async function historialCargas(rootDir, limite = 50) {
  return db().query(
    rootDir,
    `SELECT id, nombre, hash, filas_leidas, insertadas, actualizadas, sin_cambios, rechazadas, conflictos, fecha_min, fecha_max, cargado_por, cargado_en
     FROM fx_cargas ORDER BY id DESC LIMIT ?`,
    [limite]
  );
}

async function detalleCarga(rootDir, id) {
  const [c] = await db().query(rootDir, 'SELECT rechazos_json FROM fx_cargas WHERE id = ?', [id]);
  if (!c) return null;
  try {
    return JSON.parse(c.rechazos_json || '{}');
  } catch (err) {
    return {};
  }
}

async function cargar(rootDir, archivos, usuario, ahora) {
  const resultados = [];
  for (const a of archivos) {
    const conn = await db().getPool(rootDir).getConnection();
    try {
      resultados.push(await bankservice.cargarArchivo(conn, a, usuario, ahora, config));
    } catch (err) {
      resultados.push({ nombre: a.nombre, error: err.message });
    } finally {
      conn.release();
    }
  }
  return resultados;
}

const COLS = 'id, comprobante, ticket, status, side, ars, usd, creada, fecha_operacion, customer_cuit, customer_nombre, funded_by, fail_reason';

// Concilia un día (desde, hasta exclusiva).
async function obtenerDatos({ rootDir, querySybase, desde, hasta, ahora, feriados }) {
  const avisos = [];
  const mov = ibs.normalizarMovimientos(await querySybase(ibs.consultaMovimientos(desde, hasta, config)), config);
  const pend = ibs.normalizarPendientes(await querySybase(ibs.consultaPendientes(config)), config);
  avisos.push(...mov.avisos, ...pend.avisos);
  await agregarSaldos(querySybase, pend.pendientes, avisos);

  // Órdenes del día (con margen: las de un sábado, domingo o feriado van al próximo día
  // hábil) y, de cualquier fecha, las de los comprobantes que aparecen en IBS o en pendientes.
  const filas = await db().query(rootDir, `SELECT ${COLS} FROM fx_ordenes WHERE fecha_operacion >= ? AND fecha_operacion < ?`, [sumarDias(desde, -10), hasta]);
  const vistos = new Set(filas.map((f) => String(f.comprobante || '').replace(/^0+(?=\d)/, '')));
  const conMovimiento = new Set([...mov.movimientos.map((m) => m.comprobante), ...pend.pendientes.map((p) => p.comprobante)]);
  const faltan = [...conMovimiento].filter((c) => c && !vistos.has(c));
  for (let i = 0; i < faltan.length; i += 500) {
    const lote = faltan.slice(i, i + 500);
    filas.push(...(await db().query(rootDir, `SELECT ${COLS} FROM fx_ordenes WHERE comprobante IN (${lote.map(() => '?').join(', ')})`, lote)));
  }
  const ordenes = aDiaHabil(bankservice.ordenesDesdeFilas(filas), feriados).filter((o) => (o.fecha >= desde && o.fecha < hasta) || conMovimiento.has(o.comprobante));
  // Movimientos de IBS sin orden: se verifica de nuevo en MariaDB, de cualquier fecha y sin
  // ceros a la izquierda. Si la orden está, se concilia con ella (se desestima como
  // "sin operación"); si no está, queda como diferencia.
  const conOrden = new Set(ordenes.map((o) => o.comprobante));
  const codExtra = new Set(config.movsExtra ? [config.movsExtra.debito.cod, config.movsExtra.credito.cod] : []);
  const sinOrden = [...new Set(mov.movimientos.filter((m) => !codExtra.has(m.movcod)).map((m) => m.comprobante))].filter((c) => c && !conOrden.has(c));
  if (sinOrden.length > 0) {
    const encontradas = [];
    for (let i = 0; i < sinOrden.length; i += 500) {
      const lote = sinOrden.slice(i, i + 500);
      encontradas.push(...(await db().query(rootDir, `SELECT ${COLS} FROM fx_ordenes WHERE TRIM(LEADING '0' FROM comprobante) IN (${lote.map(() => '?').join(', ')})`, lote)));
    }
    const nuevas = aDiaHabil(bankservice.ordenesDesdeFilas(encontradas), feriados).filter((o) => !conOrden.has(o.comprobante));
    ordenes.push(...nuevas);
    const halladas = new Set(nuevas.map((o) => o.comprobante));
    const noFiguran = sinOrden.filter((c) => !halladas.has(c));
    avisos.push(`IBS: ${sinOrden.length} comprobante(s) con movimientos sin orden se verificaron en la base de BankService FX: ` +
      `${halladas.size} figuran (se concilian con su orden) y ${noFiguran.length} no figuran (quedan como diferencia${noFiguran.length ? `: ${noFiguran.slice(0, 20).join(', ')}${noFiguran.length > 20 ? '…' : ''}` : ''}).`);
  }
  // 25034 / 25035: la orden se busca por comprobante (receiptNumber) y, si no está, por
  // ticket (ticketNumber), en la base y de cualquier fecha.
  {
    const conTicket = new Set(ordenes.map((o) => o.ticket).filter(Boolean));
    const conComp = new Set(ordenes.map((o) => o.comprobante));
    const extrasSin = [...new Set(mov.movimientos.filter((m) => codExtra.has(m.movcod)).map((m) => m.comprobante))].filter((c) => /^\d+$/.test(c) && !conComp.has(c) && !conTicket.has(c));
    const encontradas = [];
    for (let i = 0; i < extrasSin.length; i += 500) {
      const lote = extrasSin.slice(i, i + 500);
      const ph = lote.map(() => '?').join(', ');
      encontradas.push(...(await db().query(rootDir, `SELECT ${COLS} FROM fx_ordenes WHERE TRIM(LEADING '0' FROM comprobante) IN (${ph}) OR TRIM(LEADING '0' FROM ticket) IN (${ph})`, [...lote, ...lote])));
    }
    const ids = new Set(ordenes.map((o) => o.id));
    ordenes.push(...aDiaHabil(bankservice.ordenesDesdeFilas(encontradas), feriados).filter((o) => !ids.has(o.id)));
    const ya = new Set([...ordenes.map((o) => o.comprobante), ...ordenes.map((o) => o.ticket).filter(Boolean)]);
    const noFiguran = extrasSin.filter((c) => !ya.has(c));
    if (extrasSin.length > 0) {
      avisos.push(`IBS: ${extrasSin.length} comprobante(s) de 25034/25035 se buscaron en BankService FX por receiptNumber y ticketNumber: ` +
        `${extrasSin.length - noFiguran.length} figuran y ${noFiguran.length} no figuran${noFiguran.length ? ` (${noFiguran.slice(0, 20).join(', ')}${noFiguran.length > 20 ? '…' : ''})` : ''}.`);
    }
  }
  if (ordenes.length === 0) avisos.push('No hay órdenes de BankService FX en la base para ese día: cargá el archivo.');

  // Movimientos imputados después: órdenes COMPLETED del día a las que les falta algún
  // movimiento y no lo tienen en pendientes.
  const manana = sumarDias(ahora.slice(0, 10), 1);
  if (hasta < manana) {
    const hay = new Set(mov.movimientos.map((m) => `${m.comprobante}|${m.movcod}`));
    const enPend = new Set(pend.pendientes.map((p) => `${p.comprobante}|${p.movcod}`));
    const ladoDe = new Map(config.lados.map((l) => [l.lado, l]));
    const buscar = ordenes.filter((o) => o.status === 'COMPLETED' && o.fecha >= desde && o.fecha < hasta && /^\d+$/.test(o.comprobante) &&
      ladoDe.get(o.side).movs.some((m) => !hay.has(`${o.comprobante}|${m.cod}`) && !enPend.has(`${o.comprobante}|${m.cod}`)));
    const ya = new Set(mov.movimientos.map((m) => `${m.comprobante}|${m.movcod}|${m.fecha}|${m.importe}|${m.cuecod}`));
    let encontrados = 0;
    try {
      for (let i = 0; i < buscar.length; i += 200) {
        const lote = buscar.slice(i, i + 200);
        // Por comprobante y por ticket (los 25034/25035 pueden venir con el ticket).
        const nros = [...new Set(lote.flatMap((o) => [o.comprobante, ...(/^\d{1,15}$/.test(o.ticket || '') ? [o.ticket] : [])]))];
        const filasIbs = await querySybase(consultaPosteriores(lote.reduce((min, o) => (o.fecha < min ? o.fecha : min), desde), manana, nros));
        for (const m of ibs.normalizarMovimientos(filasIbs, config).movimientos) {
          const clave = `${m.comprobante}|${m.movcod}|${m.fecha}|${m.importe}|${m.cuecod}`;
          if (ya.has(clave)) continue;
          ya.add(clave);
          mov.movimientos.push({ ...m, posterior: true });
          encontrados++;
        }
      }
      if (buscar.length) avisos.push(`IBS: se buscaron movimientos posteriores para ${buscar.length} orden(es) incompleta(s); se encontraron ${encontrados}.`);
    } catch (err) {
      avisos.push(`No se pudieron buscar los movimientos imputados en fechas posteriores: ${err.message}`);
    }
  }

  // 25034/25035 de las órdenes que se concilian contra esa sección (fundedBy BANK, o sin
  // fundedBy y sin 25001-25012) que no están en el día: se buscan por comprobante y por
  // ticket el día hábil anterior a la orden y el hábil siguiente (ver la ventana en
  // conciliar.js), aunque se concilie hoy. En IBS el número de comprobante se repite
  // entre días: de otro día solo se toma un movimiento si es de esa orden, o sea si su
  // importe es el de la orden en su moneda y su fecha está entre el día hábil anterior y el
  // hábil siguiente a la orden. Los
  // demás (de otra operación con el mismo número) se descartan.
  if (config.movsExtra) {
    const codExtraSet = new Set([config.movsExtra.debito.cod, config.movsExtra.credito.cod]);
    const conMain = new Set(mov.movimientos.filter((m) => !codExtraSet.has(m.movcod)).map((m) => m.comprobante));
    const conExtra = new Set(mov.movimientos.filter((m) => codExtraSet.has(m.movcod)).map((m) => `${m.comprobante}|${m.movcod}`));
    const nrosDe = (o) => [o.comprobante, ...(/^\d{1,15}$/.test(o.ticket || '') ? [o.ticket] : [])].filter((n) => /^\d{1,15}$/.test(n));
    const buscarExtra = ordenes.filter((o) => {
      if (o.status !== 'COMPLETED' || !(o.fecha >= desde && o.fecha < hasta)) return false;
      const fondeo = String(o.fundedBy || '').toUpperCase();
      const vaAExtra = fondeo === 'BANK' || (fondeo !== 'TENANT' && !conMain.has(o.comprobante));
      if (!vaAExtra) return false;
      const nros = nrosDe(o);
      const tiene = (cod) => nros.some((n) => conExtra.has(`${n}|${cod}`));
      return nros.length > 0 && !(tiene(config.movsExtra.debito.cod) && tiene(config.movsExtra.credito.cod));
    });
    if (buscarExtra.length > 0) {
      const ya = new Set(mov.movimientos.map((m) => `${m.comprobante}|${m.movcod}|${m.fecha}|${m.importe}|${m.cuecod}`));
      const ordenesPorNro = new Map();
      for (const o of buscarExtra) for (const n of nrosDe(o)) {
        if (!ordenesPorNro.has(n)) ordenesPorNro.set(n, []);
        ordenesPorNro.get(n).push(o);
      }
      const monedaUsd = String(config.monedas.USD);
      const fer = feriados || new Set();
      const esDeLaOrden = (m) => (ordenesPorNro.get(m.comprobante) || []).some((o) =>
        m.fecha >= diaHabilAnterior(o.fecha, fer) && m.fecha <= diaHabilSiguiente(o.fecha, fer) && m.importe === (String(m.moncod) === monedaUsd ? o.usd : o.ars));
      let encontrados = 0;
      let descartados = 0;
      try {
        for (let i = 0; i < buscarExtra.length; i += 200) {
          const lote = buscarExtra.slice(i, i + 200);
          const fechas = lote.map((o) => o.fecha).sort();
          const ventanaDesde = diaHabilAnterior(fechas[0], fer);
          const ventanaHasta = [sumarDias(diaHabilSiguiente(fechas[fechas.length - 1], fer), 1), manana].sort()[0];
          const filasIbs = await querySybase(consultaPosteriores(ventanaDesde, ventanaHasta, [...new Set(lote.flatMap(nrosDe))]));
          for (const m of ibs.normalizarMovimientos(filasIbs, config).movimientos) {
            if (!codExtraSet.has(m.movcod)) continue;
            const clave = `${m.comprobante}|${m.movcod}|${m.fecha}|${m.importe}|${m.cuecod}`;
            if (ya.has(clave)) continue;
            if (!esDeLaOrden(m)) {
              descartados++;
              continue;
            }
            ya.add(clave);
            mov.movimientos.push({ ...m, posterior: true });
            encontrados++;
          }
        }
        avisos.push(`IBS: se buscaron 25034/25035 del día hábil anterior y del siguiente para ${buscarExtra.length} orden(es); se tomaron ${encontrados}` +
          `${descartados ? ` y se descartaron ${descartados} de otras operaciones con el mismo número (importe distinto al de la orden)` : ''}.`);
      } catch (err) {
        avisos.push(`No se pudieron buscar los 25034/25035 de otros días: ${err.message}`);
      }
    }
  }

  const r = conciliar({ movimientos: mov.movimientos, pendientes: pend.pendientes, ordenes, config, feriados: feriados || new Set() });
  await completarCuentas(querySybase, r.excepciones, avisos);
  // En pantalla y en el PDF primero la compra del banco (SELL del cliente) y después la venta.
  const ordenBanco = (lista) => [...lista].sort((a, b) => (a.side || a.lado) === 'SELL' ? -1 : (b.side || b.lado) === 'SELL' ? 1 : 0);
  return { rango: { desde, hasta }, generado: ahora, lados: ordenBanco(config.lados), extrasDef: ordenBanco(config.extras), movsExtraDef: config.movsExtra, ultimaCarga: await ultimaCarga(rootDir), avisos, ...r };
}

// Historia: un registro por día y lado (lo último conciliado), con su sección 25034/25035.
function resumenPorDia(datos) {
  const dias = [...new Set(datos.ordenes.map((o) => o.fecha))].filter((f) => f >= datos.rango.desde && f < datos.rango.hasta);
  const out = [];
  for (const fecha of dias) {
    for (const l of config.lados) {
      const ind = calculo.indicadores(datos, fecha, l);
      const sem = calculo.semaforo(ind, l);
      // La sección 25034/25035 del mismo side se suma al registro del lado (compra o venta).
      const def = (config.extras || []).find((e) => e.side === l.lado);
      const ie = def ? calculo.indicadoresExtra(datos, fecha, def, config.movsExtra) : null;
      const se = ie ? calculo.semaforoExtra(ie) : { color: 'verde' };
      const pendExtra = (moneda) => (ie ? datos.pendientes.filter((p) => p.lado === def.lado && p.fecha === fecha && p.conOperacion && String(p.moncod) === String(config.monedas[moneda])).reduce((t, p) => t + p.importe, 0) : 0);
      const color = [sem.color, se.color].includes('rojo') ? 'rojo' : [sem.color, se.color].includes('amarillo') ? 'amarillo' : 'verde';
      const eb = ie ? ie.bs : { completadas: 0, ok: 0, pendientes: 0, diferencias: 0, sinRegistro: 0, porContabilizar: 0, ars: 0, usd: 0 };
      out.push({
        fecha, lado: l.lado,
        completadas: ind.bs.completadas + eb.completadas, completas: ind.bs.completas + eb.ok, pendientes: ind.bs.pendientes + eb.pendientes,
        diferencias: ind.bs.incompletas + ind.bs.sinRegistro + ind.bs.porContabilizar + eb.diferencias + eb.sinRegistro + eb.porContabilizar,
        importeArs: ind.bs.ars + eb.ars, importeUsd: ind.bs.usd + eb.usd, pendArs: ind.bs.pendArs + pendExtra('ARS'), pendUsd: ind.bs.pendUsd + pendExtra('USD'),
        excepciones: ind.excepciones.length + (ie ? ie.excepciones.length : 0), semaforo: color,
      });
    }
  }
  return out;
}

async function guardarDias(rootDir, datos, usuario) {
  const dias = resumenPorDia(datos);
  await db().query(rootDir, 'DELETE FROM fx_dias WHERE fecha >= ? AND fecha < ?', [datos.rango.desde, datos.rango.hasta]);
  for (const d of dias) {
    await db().query(
      rootDir,
      `INSERT INTO fx_dias (fecha, lado, completadas, completas, pendientes, diferencias, importe_ars, importe_usd, pend_ars, pend_usd, excepciones, semaforo, generado_en, generado_por)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [d.fecha, d.lado, d.completadas, d.completas, d.pendientes, d.diferencias, (d.importeArs / 100).toFixed(2), (d.importeUsd / 100).toFixed(2), (d.pendArs / 100).toFixed(2), (d.pendUsd / 100).toFixed(2), d.excepciones, d.semaforo, datos.generado, usuario]
    );
  }
  return new Set(dias.map((d) => d.fecha)).size;
}

async function historia(rootDir, desde, hasta) {
  const filas = await db().query(rootDir, 'SELECT * FROM fx_dias WHERE fecha >= ? AND fecha <= ? ORDER BY fecha, lado', [desde, hasta]);
  return filas.map((f) => ({
    fecha: String(f.fecha).slice(0, 10), lado: f.lado, completadas: f.completadas, completas: f.completas, pendientes: f.pendientes, diferencias: f.diferencias,
    importeArs: Math.round(Number(f.importe_ars) * 100), importeUsd: Math.round(Number(f.importe_usd) * 100),
    pendArs: Math.round(Number(f.pend_ars) * 100), pendUsd: Math.round(Number(f.pend_usd) * 100), excepciones: f.excepciones, semaforo: f.semaforo, generadoEn: f.generado_en,
  }));
}

module.exports = { completarCuentas, consultaCuentasPorCuit, obtenerDatos, cargar, ultimaCarga, historialCargas, detalleCarga, resumenPorDia, guardarDias, historia, sumarDias, consultaPosteriores, config };
