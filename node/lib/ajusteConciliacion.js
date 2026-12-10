'use strict';

// "Ajuste de conciliación FX - File": ejecuta los débitos y créditos que faltan según
// el archivo de excepciones de la Conciliación FX (excepciones-fx-....csv, separado
// por ";" y con coma decimal, tal cual se exporta desde la pantalla). Corre en el
// servidor, como las otras corridas de archivo (ver corridaCsv.js y POST /api/corridas).
//
// Por cada fila ejecutable (tipos de TIPOS_EJECUTABLES, con un movimiento de la
// conciliación FX) hace el movimiento de la columna Movimiento en la Cuenta, por el
// Importe y la Moneda de la fila, con la Fecha de la operación y el Comprobante. El
// código de transacción sale de Sybase (tgt_transaccion, por sistema y movimiento:
// tipofunc 0 = débito, 1 = crédito). Controles antes de mover plata:
//   - sistemas 3, 4 y 5 abiertos en Sybase;
//   - el movimiento no está ya en IBS (tgl_movimientos) ni en débitos pendientes;
//   - el ajuste no se hizo antes (tabla ajustes_conciliacion) ni se repite en el archivo.
// Las filas que no se ejecutan van al archivo de error con el motivo.

const fxConfig = require('./fx/config');
const loopConfig = require('./transfCaCc/config');
const { csvEscape, generateIdMensaje } = require('./corridaCsv');

const FLOW = 'Ajuste de conciliación FX - File';
const FLOW_LOOP = 'Ajuste de conciliación Loop - File';
const TIPOS_EJECUTABLES = ['Falta el débito 25034 o el crédito 25035', 'COMPLETED sin registro en IBS', 'Faltan movimientos en IBS'];
// Conciliación Loop: el archivo de ajuste trae una fila por movimiento (el débito
// 25030/25032 en la Caja de Ahorro del cliente y el crédito 25031/25033 en la Cuenta
// Corriente de la moneda). Los tipos de 25032/25033 vienen con "(25032-25033)" al final.
const TIPOS_EJECUTABLES_LOOP = ['Falta el crédito 25031', 'Falta el crédito 25033', 'APPROVED sin registro en IBS'];
// Renglones de cada movimiento, como los arma el proceso de BankService (ejemplo real de
// una venta de USD del banco, 25001 a 25006): prefijo, y si van con el CUIT y nombre del
// cliente de la orden o con los de Cocos Capital S.A. (aunque la cuenta sea de la otra
// parte). Los movimientos que no están acá usan "Benef." para un crédito y "Orig." para
// un débito, con el CUIT y el titular de la fila.
const COCOS = { cuit: '30708424478', nombre: 'COCOS CAPITAL S.A' };
const RENGLONES = {
  25001: { pref: 'Benef', quien: 'cliente' },
  25002: { pref: 'Orig.', quien: 'cocos' },
  25003: { pref: 'Benef', quien: 'cliente' },
  25004: { pref: 'Orig.', quien: 'cliente' },
  25005: { pref: 'Benef', quien: 'cocos' },
  25006: { pref: 'Orig.', quien: 'cliente' },
};

const sinPar = (tipo) => String(tipo || '').replace(/\s*\(\d{5}-\d{5}\)\s*$/, '').trim();
const OUT_HEADERS = ['comprobante', 'movimiento', 'tipoMovimiento', 'cuenta', 'moneda', 'importe', 'fecha', 'titular', 'cuit', 'idMensaje', 'realizado', 'resultado'];

// Movimientos de la conciliación FX: sistema de la cuenta (3 = Cuenta Corriente para
// las cuentas fijas de Cocos, 5 = Caja de Ahorro del cliente) y cuenta fija si la tiene.
function movimientosFx(config = fxConfig) {
  const m = new Map();
  for (const l of config.lados) for (const x of l.movs) m.set(x.cod, { sistcod: x.cuentaFija ? '3' : '5', cuentaFija: x.cuentaFija || '' });
  if (config.movsExtra) for (const x of [config.movsExtra.debito, config.movsExtra.credito]) m.set(x.cod, { sistcod: '5', cuentaFija: '' });
  return m;
}

// Movimientos de la conciliación Loop: débitos en la Caja de Ahorro del cliente (5) y
// créditos en la Cuenta Corriente de su moneda (3, config.cuentasCredito).
function movimientosLoop(config = loopConfig) {
  const m = new Map();
  for (const g of config.grupos) {
    m.set(g.movDebito, { sistcod: '5', cuentaFija: '' });
    m.set(g.movCredito, { sistcod: '3', cuentaFija: (config.cuentasCredito || {})[g.movCredito] || '' });
  }
  return m;
}

// Por flow: qué movimientos y qué tipos de excepción ajusta.
function perfilDe(flowName, d = {}) {
  if (flowName === FLOW_LOOP) return { movs: movimientosLoop(d.loopConfig || loopConfig), tipos: TIPOS_EJECUTABLES_LOOP, nombre: 'Loop', monedas: (d.loopConfig || loopConfig).monedas };
  const cfg = d.fxConfig || fxConfig;
  return { movs: movimientosFx(cfg), tipos: TIPOS_EJECUTABLES, nombre: 'FX', monedas: cfg.monedas };
}

// Cuenta fija del movimiento en esa moneda ('' si va en la cuenta del cliente).
const cuentaFijaDe = (mov, moneda) => (!mov.cuentaFija ? '' : typeof mov.cuentaFija === 'string' ? mov.cuentaFija : mov.cuentaFija[moneda] || '');

// --- Archivo ------------------------------------------------------------------------

function parseLinea(line, sep) {
  const cells = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cell += '"'; i++; } else q = false;
      } else cell += ch;
    } else if (ch === '"' && cell === '') q = true;
    else if (ch === sep) { cells.push(cell.trim()); cell = ''; } else cell += ch;
  }
  cells.push(cell.trim());
  return cells;
}

const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();

// Devuelve { filas: [{ fila, linea, tipo, comprobante, movcod, titular, cuenta, cuit, moneda, fecha, importe }], error }
function leerArchivo(texto) {
  const lineas = String(texto || '').replace(/^﻿/, '').split(/\r\n|\r|\n/).filter((l) => l.trim() !== '');
  if (lineas.length < 2) return { filas: [], error: 'El archivo no tiene filas con datos (además del encabezado).' };
  const sep = lineas[0].includes(';') ? ';' : ',';
  const enc = parseLinea(lineas[0], sep).map(norm);
  const col = (nombre) => enc.indexOf(norm(nombre));
  const req = ['Tipo', 'Comprobante', 'Movimiento', 'Titular', 'Cuenta', 'CUIT', 'Moneda', 'Fecha', 'Importe'];
  const faltan = req.filter((h) => col(h) < 0);
  if (faltan.length) return { filas: [], error: `Faltan columnas del archivo de excepciones de FX: ${faltan.join(', ')}.` };
  const filas = lineas.slice(1).map((linea, i) => {
    const f = parseLinea(linea, sep);
    const g = (h) => (f[col(h)] == null ? '' : f[col(h)]);
    return {
      fila: i + 1, celdas: f, tipo: g('Tipo'), comprobante: g('Comprobante').replace(/^0+(?=\d)/, ''), movcod: g('Movimiento'),
      titular: g('Titular'), cuenta: g('Cuenta'), cuit: g('CUIT'), moneda: g('Moneda').toUpperCase(), fecha: g('Fecha'), importe: g('Importe'),
    };
  });
  return { filas, error: '' };
}

// "1.234,56" / "1234,56" / "1234.56" -> "1234.56" (null si no es un importe positivo).
function importeApi(v) {
  let s = String(v || '').trim().replace(/[$\sUS]/g, '');
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(s) || Number(s) <= 0) return null;
  return Number(s).toFixed(2);
}

// "04/12/2026" -> "2026-12-04"
function fechaIso(v) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(v || '').trim());
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
}

// Texto para los renglones: sin comillas, barras ni caracteres de control (el body es JSON).
const textoSeguro = (s, max = 60) => String(s || '').replace(/["\\\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

// --- Consultas a Sybase (una sola de cada una para todo el archivo) -----------------

function queryTransacciones(movcods) {
  const lista = [...new Set(movcods)].filter((m) => /^\d{1,9}$/.test(m));
  return `select sistcod, trancod, movcod, tipofunc
from Banksys..tgt_transaccion
where paiscod = 54 and bcocod = 312 and sistcod in (3, 5) and movcod in (${lista.join(', ')})`;
}

function queryEnIbs(desdeIso, movcods, comprobantes) {
  return `select a.comnro, a.movcod, a.moncod, a.cuecod
from tgl_movimientos a
where a.fecmov >= '${desdeIso.replace(/-/g, '')}' and a.concod = ' '
  and a.movcod in (${[...new Set(movcods)].join(', ')})
  and a.comnro in (${[...new Set(comprobantes)].join(', ')})`;
}

function queryPendientes(movcods, comprobantes) {
  return `select b.comnro, a.movcod, b.moncod, b.cuecod
From Banksys..tgl_deb_pendientes b
inner join Banksys..tgt_transaccion a on b.paiscod = a.paiscod and b.bcocod = a.bcocod and b.sistcod = a.sistcod and b.trancod = a.trancod
Where b.paiscod = 54 and b.bcocod = 312 and b.succod = 1
  and a.movcod in (${[...new Set(movcods)].join(', ')})
  and b.comnro in (${[...new Set(comprobantes)].join(', ')})`;
}

const entero = (v) => {
  const s = String(v == null ? '' : v).trim().replace(/\.0+$/, '');
  return /^-?\d+$/.test(s) ? String(parseInt(s, 10)) : s;
};

// --- Corrida ------------------------------------------------------------------------

// c: estado de la corrida (ver corridaCsv.ejecutar). d: dependencias, además de las de
// corridaCsv: querySybase(sql), ajustesHechos(claves) -> [clave], registrarAjuste(rec).
async function ejecutar(c, d) {
  const ahora = d.ahora || (() => Date.now());
  const perfil = perfilDe(c.flow.name, d);
  const movsFx = perfil.movs;
  const monedas = perfil.monedas || { ARS: '0', USD: '2' };
  const texto = (t) => { c.texto = t; c.actualizada = ahora(); };
  const terminar = (estado, t) => { c.estado = estado; c.finalizada = ahora(); texto(t); };
  const okRows = [];
  const errorRows = [];
  c.stepCounts = c.flow.steps.map(() => ({ ok: 0, error: 0, skipped: 0, errorTypes: {} }));
  c.contraasientoCounts = { ok: 0, error: 0 };
  c.archivos = { ok: null, error: null, consulta: null };
  c.avisos = c.avisos || [];
  c.log = c.log || [];
  let runLogFileName = null;
  const enviadas = { ok: 0, error: 0 };
  const runId = () => String(runLogFileName).replace(/^http\//, '').replace(/\.log$/, '');
  const lineaOk = (r) => OUT_HEADERS.map((h) => csvEscape(r[h])).join(',');
  const lineaError = (r) => [...r.celdas, r.idMensaje || '', r.motivo].map(csvEscape).join(',');

  async function flush() {
    try {
      while (enviadas.ok < okRows.length) { await d.appendOutput(runId(), 'ok', OUT_HEADERS.join(','), lineaOk(okRows[enviadas.ok])); enviadas.ok++; }
      while (enviadas.error < errorRows.length) { await d.appendOutput(runId(), 'error', null, lineaError(errorRows[enviadas.error])); enviadas.error++; }
    } catch (err) {
      if (!enviadas.avisado) c.avisos.push(`No se pudo ir guardando el archivo de salida fila por fila (se guarda completo al final): ${err.message}`);
      enviadas.avisado = true;
    }
  }

  async function cerrar(estado, t) {
    let extra = '';
    try {
      if (runLogFileName) {
        const r = { ok: null, error: null, consulta: null };
        if (okRows.length) r.ok = await d.guardarOutput(runId(), 'ok', [OUT_HEADERS.join(','), ...okRows.map(lineaOk)].join('\r\n'));
        if (errorRows.length) r.error = await d.guardarOutput(runId(), 'error', errorRows.map(lineaError).join('\r\n'));
        c.archivos = r;
        const nombres = [r.ok, r.error].filter(Boolean);
        if (nombres.length) extra = ` Guardado en files/: ${nombres.join(', ')}.`;
        await d.appendRunSummary(runLogFileName, {
          flowName: c.flow.name, username: c.usuario, okFileName: r.ok, errorFileName: r.error,
          pasosOk: okRows.filter((x) => x.realizado === 's').length, pasosError: errorRows.length,
        });
      }
    } catch (err) {
      extra = ` No se pudieron guardar los archivos de salida: ${err.message}`;
    }
    terminar(estado, t + extra);
  }

  try {
    const { filas, error } = leerArchivo(c.csvText);
    c.total = filas.length;
    if (error) { terminar('rechazada', `No se procesó el archivo: ${error}`); return c; }

    texto('Verificando que los sistemas estén abiertos en Sybase...');
    let sistemas;
    try {
      sistemas = await d.sistemasAbiertos();
    } catch (err) {
      terminar('rechazada', `No se procesó el archivo: no se pudo verificar que los sistemas estén abiertos en Sybase (${err.message})`);
      return c;
    }
    if (!sistemas.abiertos) { terminar('rechazada', `No se procesó el archivo. ${sistemas.motivo} No se ejecutó ningún movimiento ni se generó ningún archivo de salida.`); return c; }

    // Validación de cada fila (sin tocar el banco).
    for (const f of filas) {
      const mov = movsFx.get(f.movcod);
      f.importeApi = importeApi(f.importe);
      f.fechaIso = fechaIso(f.fecha);
      f.monedaCod = monedas[f.moneda];
      const fija = mov ? cuentaFijaDe(mov, f.moneda) : '';
      if (!perfil.tipos.includes(sinPar(f.tipo))) f.motivo = `Tipo de excepción "${f.tipo}": no es un movimiento faltante, no se ajusta.`;
      else if (!mov) f.motivo = `Movimiento "${f.movcod}" no es de la conciliación ${perfil.nombre}.`;
      else if (!/^\d+$/.test(f.comprobante)) f.motivo = `Comprobante inválido "${f.comprobante}".`;
      else if (!/^\d+$/.test(f.cuenta)) f.motivo = f.cuenta ? `Cuenta "${f.cuenta}" ambigua o inválida: completá una sola cuenta.` : 'Falta la cuenta.';
      else if (mov.cuentaFija && !fija) f.motivo = `No hay cuenta configurada para el ${f.movcod} en ${f.moneda}.`;
      else if (fija && f.cuenta !== fija) f.motivo = `El ${f.movcod} en ${f.moneda} va en la cuenta ${fija} y la fila dice ${f.cuenta}.`;
      else if (f.monedaCod == null) f.motivo = `Moneda "${f.moneda}" inválida.`;
      else if (!f.importeApi) f.motivo = `Importe "${f.importe}" inválido.`;
      else if (!f.fechaIso) f.motivo = `Fecha "${f.fecha}" inválida (dd/mm/aaaa).`;
      else f.sistcod = mov.sistcod;
      f.clave = `${f.comprobante}|${f.movcod}|${f.moneda}`;
    }
    const validas = filas.filter((f) => !f.motivo);

    if (validas.length > 0) {
      texto('Buscando las transacciones y los movimientos ya registrados en Sybase...');
      try {
        const trans = await d.querySybase(queryTransacciones(validas.map((f) => f.movcod)));
        const porMov = new Map();
        for (const t of trans) {
          const k = `${entero(t.sistcod)}|${entero(t.movcod)}`;
          if (!porMov.has(k)) porMov.set(k, []);
          porMov.get(k).push({ trancod: entero(t.trancod), tipofunc: entero(t.tipofunc) });
        }
        const desde = validas.map((f) => f.fechaIso).sort()[0];
        const enIbs = new Set((await d.querySybase(queryEnIbs(desde, validas.map((f) => f.movcod), validas.map((f) => f.comprobante))))
          .map((m) => `${entero(m.comnro)}|${entero(m.movcod)}|${entero(m.moncod)}`));
        const enPend = new Set((await d.querySybase(queryPendientes(validas.map((f) => f.movcod), validas.map((f) => f.comprobante))))
          .map((m) => `${entero(m.comnro)}|${entero(m.movcod)}|${entero(m.moncod)}`));
        const hechos = new Set(await d.ajustesHechos(validas.map((f) => f.clave)));
        // Cliente de la orden de BankService (FX): para los renglones que van con sus datos
        // aunque la fila sea de una cuenta de Cocos (25001, 25006).
        const conPlantilla = validas.filter((f) => RENGLONES[f.movcod]);
        const clientes = conPlantilla.length && d.clientesFx ? await d.clientesFx([...new Set(conPlantilla.map((f) => f.comprobante))]) : new Map();
        const enArchivo = new Set();
        for (const f of validas) {
          const t = porMov.get(`${f.sistcod}|${f.movcod}`) || [];
          const kIbs = `${f.comprobante}|${f.movcod}|${f.monedaCod}`;
          const plantilla = RENGLONES[f.movcod];
          const cliente = plantilla && plantilla.quien === 'cliente' ? clientes.get(f.comprobante) : null;
          if (t.length === 0) f.motivo = `No se encontró el movimiento ${f.movcod} para el sistema ${f.sistcod} en Sybase (tgt_transaccion).`;
          else if (plantilla && plantilla.quien === 'cliente' && !(cliente && cliente.cuit)) f.motivo = `No se encontró la orden ${f.comprobante} en BankService FX para tomar el CUIT y el nombre del cliente.`;
          else if (enIbs.has(kIbs)) f.motivo = `El ${f.movcod} del comprobante ${f.comprobante} ya está en IBS: no se ajusta.`;
          else if (enPend.has(kIbs)) f.motivo = `El ${f.movcod} del comprobante ${f.comprobante} está en débitos pendientes: no se ajusta.`;
          else if (hechos.has(f.clave)) f.motivo = `El ajuste del ${f.movcod} del comprobante ${f.comprobante} ya se hizo antes: no se repite.`;
          else if (enArchivo.has(f.clave)) f.motivo = `Fila repetida en el archivo (comprobante ${f.comprobante}, ${f.movcod}, ${f.moneda}).`;
          else {
            // La API recibe en Transaccion el código de movimiento (25001, 25034...), como
            // en los movimientos que genera el proceso.
            f.trancod = f.movcod;
            f.tipoMovimiento = t[0].tipofunc === '1' ? 'Crédito' : 'Débito';
            if (plantilla) {
              const quien = plantilla.quien === 'cocos' ? COCOS : cliente;
              f.renglon1 = `${plantilla.pref}: ${plantilla.quien === 'cocos' ? 'CUIT' : 'CUIL'} Nro.: ${textoSeguro(quien.cuit, 20)}`;
              f.renglon2 = `Nom.: ${textoSeguro(quien.nombre, 50)}`;
            } else {
              f.renglon1 = `${f.tipoMovimiento === 'Crédito' ? 'Benef.' : 'Orig.'}: CUIL Nro.: ${textoSeguro(f.cuit, 20)}`;
              f.renglon2 = `Nom.: ${textoSeguro(f.titular, 50)}`;
            }
            enArchivo.add(f.clave);
          }
        }
      } catch (err) {
        terminar('rechazada', `No se procesó el archivo: no se pudieron consultar Sybase o MariaDB (${err.message}).`);
        return c;
      }
    }

    runLogFileName = d.nuevoRunLogFileName(c.flow);
    c.logFileName = runLogFileName;
    for (let i = 0; i < filas.length; i++) {
      const f = filas[i];
      c.fila = i + 1;
      texto(`Procesando fila ${i + 1} de ${filas.length}...`);
      f.idMensaje = generateIdMensaje(ahora());
      let entries;
      if (f.motivo) {
        entries = [{ name: `Fila ${f.fila}`, status: 'Error', errorMessage: f.motivo, durationMs: 0 }];
        c.stepCounts[0].skipped++;
      } else {
        const inputs = {
          ajusteSistema: f.sistcod, ajusteMoneda: f.monedaCod, ajusteCuenta: f.cuenta, ajusteTransaccion: f.trancod,
          ajusteFecha: f.fechaIso, ajusteImporte: f.importeApi, ajusteComprobante: f.comprobante,
          ajusteRenglon1: f.renglon1,
          ajusteRenglon2: f.renglon2,
          idMensajeGenerado: f.idMensaje,
        };
        try {
          const r = await d.runFlow(c.flow.name, inputs, runLogFileName);
          runLogFileName = r.runLogFileName || runLogFileName;
          entries = r.log;
        } catch (err) {
          entries = [{ name: `Fila ${f.fila}`, status: 'Error', errorMessage: err.message, durationMs: 0 }];
        }
        const ok = entries.length > 0 && entries.every((e) => e.status === 'Success');
        if (ok) {
          c.stepCounts[0].ok++;
          try {
            await d.registrarAjuste({
              comprobante: f.comprobante, movcod: f.movcod, moneda: f.moneda, cuenta: f.cuenta, importe: f.importeApi, fecha: f.fechaIso,
              sistcod: f.sistcod, trancod: f.trancod, tipoExcepcion: f.tipo, titular: f.titular, cuit: f.cuit, idMensaje: f.idMensaje,
            });
          } catch (err) {
            c.avisos.push(`El ajuste del comprobante ${f.comprobante} (${f.movcod}) se hizo pero no se pudo registrar: ${err.message}`);
          }
        } else {
          c.stepCounts[0].error++;
          const fallo = entries.find((e) => e.status !== 'Success' && e.errorMessage);
          f.motivo = fallo ? (fallo.isBusinessRejection && fallo.businessRejectionMessage) || fallo.errorMessage : 'El banco no confirmó el movimiento.';
        }
      }
      okRows.push({
        comprobante: f.comprobante, movimiento: f.movcod, tipoMovimiento: f.tipoMovimiento || '', cuenta: f.cuenta, moneda: f.moneda,
        importe: f.importeApi || f.importe, fecha: f.fechaIso || f.fecha, titular: f.titular, cuit: f.cuit, idMensaje: f.motivo && !f.trancod ? '' : f.idMensaje,
        realizado: f.motivo ? 'n' : 's', resultado: f.motivo || 'OK',
      });
      if (f.motivo) errorRows.push(f);
      c.log.push(...entries.map((e) => ({ ...e, name: `Fila ${f.fila} — ${e.name}` })));
      if (c.log.length > 2000) c.log.splice(0, c.log.length - 2000);
      c.procesadas = i + 1;
      c.filasOk = okRows.filter((x) => x.realizado === 's').length;
      c.filasError = errorRows.length;
      await flush();
    }
    await cerrar('terminada', `Listo: ${filas.length} fila(s), ${c.filasOk} ajuste(s) hecho(s) y ${c.filasError} sin ejecutar.`);
  } catch (err) {
    await cerrar('error', `La corrida se cortó por un error: ${err.message}.`);
  }
  return c;
}

const FLOWS = [FLOW, FLOW_LOOP];

module.exports = { RENGLONES, COCOS, FLOW, FLOW_LOOP, FLOWS, TIPOS_EJECUTABLES, TIPOS_EJECUTABLES_LOOP, movimientosLoop, perfilDe, leerArchivo, importeApi, fechaIso, movimientosFx, queryTransacciones, queryEnIbs, queryPendientes, ejecutar };
