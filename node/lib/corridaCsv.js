'use strict';

// Corridas de archivo (flows con inputMode "csv": "Alta de Plazo Fijos - File" y
// "Transferencia DEBIN - File") procesadas EN EL SERVIDOR, en segundo plano. Antes
// este loop corría en el navegador (runFlowFromCsv en wwwroot/app.js): un refresco
// de pantalla cortaba el archivo a la mitad y la fila en curso quedaba hecha en el
// banco pero sin registrar. Acá la corrida sigue aunque se cierre o se refresque la
// pantalla, y cada fila se registra (antiduplicado, dbn_consulta, archivos de
// salida) apenas termina. La pantalla solo muestra el avance (GET /api/corridas/:id).
//
// La lógica es la misma que tenía el navegador, fila por fila. Todo lo que toca
// afuera (banco, Sybase, MariaDB, archivos) llega por "d" (dependencias), así se
// puede testear sin nada real.

const PF_FLOW = 'Alta de Plazo Fijos - File';
const DEBIN_FLOW = 'Transferencia DEBIN - File';
const PF_SOLO_ALTA_FLOW = 'Alta de Plazo Fijo (solo)';
const RECUPERA_CUENTAS_FLOW = 'Recupera cuentas (SQL)';
const DEBIN_CONSULTAR_FLOW = 'Consulta DEBIN (solo)';

const DEBIN_CONSULTA_DELAY_SECONDS = 30;
const DEBIN_CONSULTA_REINTENTO_SECONDS = 20;
const DEBIN_CONSULTA_MAX_INTENTOS = 6;
const DEBIN_ESTADOS_INTERMEDIOS = ['2000', '0500'];
const DEBIN_ESTADO_ACREDITADO = '0600';
const DEBIN_ESTADOS_INTERMEDIOS_TEXTO = ['INICIADO', 'EN CURSO'];

const PF_OUT_HEADERS = ['numeroComprobante', 'cuit', 'apellidoNombre', 'operacion', 'vencimiento', 'tem', 'tna', 'importeNeto', 'montoCapital', 'montoInteres', 'otros', 'idMensaje', 'realizado'];

const DEBIN_CONSULTA_COLUMNS = [
  'numError', 'titulo', 'mensaje', 'debugSrc', 'debugDesc', 'responseId',
  'codigoRespuesta', 'descripcionRespuesta', 'evaluacionReglas', 'evaluacionPuntaje',
  'operacionId',
  'compradorCodigo', 'compradorTitular', 'compradorCuit',
  'compradorCuentaBanco', 'compradorCuentaSucursal', 'compradorCuentaTerminal',
  'compradorCuentaAlias', 'compradorCuentaCbu', 'compradorCuentaEsTitular',
  'compradorCuentaMoneda', 'compradorCuentaTipo', 'compradorCuentaEndpointId',
  'compradorEstadoDescripcion', 'compradorEstadoCodigo',
  'detalleFecha', 'detalleConcepto', 'detalleIdUsuario', 'detalleIdComprobante',
  'detalleMoneda', 'detalleImporte', 'detalleDevolucion', 'detalleImporteComision',
  'detalleComision', 'detalleFechaExpiracion', 'detalleDescripcion',
  'detalleIdOperacionOriginal', 'detallePaymentReference', 'detalleCodigoPostal',
  'detalleMcc', 'detalleDevolucionParcial', 'detalleForzado',
  'vendedorCodigo', 'vendedorTitular', 'vendedorCuit',
  'vendedorCuentaBanco', 'vendedorCuentaSucursal', 'vendedorCuentaTerminal',
  'vendedorCuentaAlias', 'vendedorCuentaCbu', 'vendedorCuentaEsTitular',
  'vendedorCuentaMoneda', 'vendedorCuentaTipo', 'vendedorCuentaEndpointId',
  'estadoCodigo', 'estadoDescripcion', 'garantiaOk', 'tipoOperacion', 'loteId', 'fechaNegocio',
];
const DEBIN_CONSULTA_HEADERS = [
  'idMensaje', 'idComprobante', 'idOperacion',
  'creditoCuit', 'creditoCbu', 'creditoTitular',
  'debitoCuit', 'debitoCbu', 'debitoTitular',
  'moneda', 'importe',
  'codigoRespuestaTransferencia', 'descripcionRespuestaTransferencia', 'realizado',
  ...DEBIN_CONSULTA_COLUMNS, 'errorConsulta',
];

// --- CSV (mismo parseo que tenía el navegador) -------------------------------------

function parseCsvLine(line) {
  const cells = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"' && cell === '') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += ch;
    }
  }
  cells.push(cell.trim());
  return cells;
}

function parseCsvText(text) {
  return String(text || '')
    .replace(/^﻿/, '')
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map(parseCsvLine);
}

function csvEscape(value) {
  const str = value == null ? '' : String(value);
  return /[",\n]/.test(str) ? '"' + str.replace(/"/g, '""') + '"' : str;
}

// --- Helpers (mismos criterios que tenía el navegador) -----------------------------

function classifyStepErrorType(entry) {
  if (!entry) return 'No se llegó a ejecutar';
  if (entry.isVariableMismatch) return 'CUIT no coincide con el CBU';
  if (entry.isBusinessRejection) return entry.businessRejectionMessage || 'Rechazo de negocio';
  return 'Otro motivo';
}

function clasificarEstadoDebin(codigo, descripcion) {
  const texto = (v) => String(v == null ? '' : v).trim().toUpperCase();
  const cod = texto(codigo);
  const desc = texto(descripcion);
  const numero = [cod, desc].map((v) => v.replace(/\D/g, '')).find((x) => /^\d{3,4}$/.test(x));
  if (numero) {
    const normalizado = numero.padStart(4, '0');
    if (DEBIN_ESTADOS_INTERMEDIOS.includes(normalizado)) return 'intermedio';
    return normalizado === DEBIN_ESTADO_ACREDITADO ? 'aceptar' : 'rechazar';
  }
  if (!cod) return 'sin-estado';
  if (DEBIN_ESTADOS_INTERMEDIOS_TEXTO.includes(cod)) return 'intermedio';
  return cod === 'ACREDITADO' ? 'aceptar' : 'rechazar';
}

const val = (x) => (x != null ? x : '');

function extractDebinConsultaFields(parsed) {
  const response = (parsed && parsed.params && parsed.params.response) || {};
  const respuesta = response.respuesta || {};
  const evaluacion = respuesta.evaluacion || {};
  const operacion = response.operacion || {};
  const comprador = operacion.comprador || {};
  const compradorCuenta = comprador.cuenta || {};
  const estadoComprador = comprador.estadoComprador || {};
  const detalle = operacion.detalle || {};
  const vendedor = operacion.vendedor || {};
  const vendedorCuenta = vendedor.cuenta || {};
  const estado = operacion.estado || {};
  return {
    numError: val(parsed && parsed.numError), titulo: val(parsed && parsed.titulo), mensaje: val(parsed && parsed.mensaje),
    debugSrc: val(parsed && parsed.debug_src), debugDesc: val(parsed && parsed.debug_desc), responseId: val(response.id),
    codigoRespuesta: val(respuesta.codigo), descripcionRespuesta: val(respuesta.descripcion),
    evaluacionReglas: val(evaluacion.reglas), evaluacionPuntaje: val(evaluacion.puntaje), operacionId: val(operacion.id),
    compradorCodigo: val(comprador.codigo), compradorTitular: val(comprador.titular), compradorCuit: val(comprador.cuit),
    compradorCuentaBanco: val(compradorCuenta.banco), compradorCuentaSucursal: val(compradorCuenta.sucursal),
    compradorCuentaTerminal: val(compradorCuenta.terminal), compradorCuentaAlias: val(compradorCuenta.alias),
    compradorCuentaCbu: val(compradorCuenta.cbu), compradorCuentaEsTitular: val(compradorCuenta.esTitular),
    compradorCuentaMoneda: val(compradorCuenta.moneda), compradorCuentaTipo: val(compradorCuenta.tipo),
    compradorCuentaEndpointId: val(compradorCuenta.endpointId),
    compradorEstadoDescripcion: val(estadoComprador.descripcion), compradorEstadoCodigo: val(estadoComprador.codigo),
    detalleFecha: val(detalle.fecha), detalleConcepto: val(detalle.concepto), detalleIdUsuario: val(detalle.idUsuario),
    detalleIdComprobante: val(detalle.idComprobante), detalleMoneda: val(detalle.moneda), detalleImporte: val(detalle.importe),
    detalleDevolucion: val(detalle.devolucion), detalleImporteComision: val(detalle.importeComision),
    detalleComision: val(detalle.comision), detalleFechaExpiracion: val(detalle.fechaExpiracion),
    detalleDescripcion: val(detalle.descripcion), detalleIdOperacionOriginal: val(detalle.idOperacionOriginal),
    detallePaymentReference: val(detalle.paymentReference), detalleCodigoPostal: val(detalle.codigoPostal),
    detalleMcc: val(detalle.mcc), detalleDevolucionParcial: val(detalle.devolucionParcial), detalleForzado: val(detalle.forzado),
    vendedorCodigo: val(vendedor.codigo), vendedorTitular: val(vendedor.titular), vendedorCuit: val(vendedor.cuit),
    vendedorCuentaBanco: val(vendedorCuenta.banco), vendedorCuentaSucursal: val(vendedorCuenta.sucursal),
    vendedorCuentaTerminal: val(vendedorCuenta.terminal), vendedorCuentaAlias: val(vendedorCuenta.alias),
    vendedorCuentaCbu: val(vendedorCuenta.cbu), vendedorCuentaEsTitular: val(vendedorCuenta.esTitular),
    vendedorCuentaMoneda: val(vendedorCuenta.moneda), vendedorCuentaTipo: val(vendedorCuenta.tipo),
    vendedorCuentaEndpointId: val(vendedorCuenta.endpointId),
    estadoCodigo: val(estado.codigo), estadoDescripcion: val(estado.descripcion), garantiaOk: val(operacion.garantiaOk),
    tipoOperacion: val(operacion.tipo), loteId: val(operacion.loteId), fechaNegocio: val(operacion.fechaNegocio),
  };
}

function normalizeMonedaCodigo(raw) {
  const value = String(raw || '').trim();
  const numeric = value.replace(/^0+(?=\d)/, '');
  if (numeric === '32') return 'ARS';
  if (numeric === '840') return 'USD';
  return value.toUpperCase();
}

const transferidoHoyKey = (cuit, moneda, destinatario) => `${cuit}|${normalizeMonedaCodigo(moneda)}|${destinatario}`;

function formatDurationShort(ms) {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

// IdMensaje por fila: PFC + yyyyMMddHHmmssfff (hora local), nunca repetido dentro del
// proceso (si dos filas caen en el mismo milisegundo, la segunda usa el siguiente).
let ultimoIdMensajeMs = 0;
function generateIdMensaje(ahoraMs = Date.now()) {
  const ms = Math.max(ahoraMs, ultimoIdMensajeMs + 1);
  ultimoIdMensajeMs = ms;
  const now = new Date(ms);
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return `PFC${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}${pad(now.getMilliseconds(), 3)}`;
}

function entradaError(name, errorMessage, extra = {}) {
  return { name, status: 'Error', requestSummary: null, responseSummary: null, httpStatusCode: null, durationMs: 0, errorMessage, ...extra };
}

// --- Corrida ---------------------------------------------------------------------

// c: estado de la corrida (lo lee la pantalla). Se va actualizando acá.
// d: dependencias (ver crearDependencias en server.js):
//   runFlow(flowName, inputs, runLogFileName) -> { log, runLogFileName }
//   sistemasAbiertos() -> { abiertos, motivo }
//   debitosPendientes(cuentas) -> { porCuenta }
//   duplicadosPf(ops) -> [{cuit, numeroComprobante}]; duplicadosDebin(trans) -> [{debitoCuit, idComprobante}]
//   limitesDebin(cuits) -> { limites, acumulado: {cuit: {ARS:{mismo,terceros}, USD:{...}}} }
//   registrarOperaciones(ops); registrarDbnConsulta(rows)
//   appendOutput(runId, variant, header, line); guardarOutput(runId, variant, content) -> fileName
//   registrarDbnConsultaArchivo(content); appendRunSummary(runLogFileName, summary)
//   nuevoRunLogFileName(flow); nuevoRunId(flowName); sleep(ms); ahora()
async function ejecutar(c, d) {
  const flow = c.flow;
  const esPf = flow.name === PF_FLOW;
  const esDebin = flow.name === DEBIN_FLOW;
  const sleep = d.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const ahora = d.ahora || (() => Date.now());
  const texto = (t) => {
    c.texto = t;
    c.actualizada = ahora();
  };
  const terminar = (estado, t) => {
    c.estado = estado;
    c.finalizada = ahora();
    texto(t);
  };

  const pfDetailRows = [];
  const debinDetailRows = [];
  const debinConsultaRows = [];
  const errorRows = [];
  const successfulOperations = [];
  const stepCounts = flow.steps.map(() => ({ ok: 0, error: 0, skipped: 0, errorTypes: {} }));
  const contraasientoCounts = { ok: 0, error: 0 };
  c.stepCounts = stepCounts;
  c.contraasientoCounts = contraasientoCounts;
  c.archivos = { ok: null, error: null, consulta: null };
  c.avisos = c.avisos || [];
  c.log = c.log || [];
  const agregarLog = (entries) => {
    c.log.push(...entries);
    if (c.log.length > 2000) c.log.splice(0, c.log.length - 2000);
  };

  let runLogFileName = null;
  const enviadas = { ok: 0, error: 0 };
  const runIdDe = (logName) => String(logName).replace(/^http\//, '').replace(/\.log$/, '');

  // Las líneas nuevas de los archivos OK/error van a files/ apenas termina cada fila.
  async function flushIncremental() {
    if (!runLogFileName) return;
    const runId = runIdDe(runLogFileName);
    try {
      while (enviadas.ok < pfDetailRows.length) {
        await d.appendOutput(runId, 'ok', PF_OUT_HEADERS.join(','), PF_OUT_HEADERS.map((h) => csvEscape(pfDetailRows[enviadas.ok][h])).join(','));
        enviadas.ok++;
      }
      while (enviadas.error < errorRows.length) {
        await d.appendOutput(runId, 'error', null, errorRows[enviadas.error].map(csvEscape).join(','));
        enviadas.error++;
      }
    } catch (err) {
      if (!enviadas.avisado) c.avisos.push(`No se pudo ir guardando el archivo de salida fila por fila (se guarda completo al final): ${err.message}`);
      enviadas.avisado = true;
    }
  }

  async function guardarArchivos() {
    const r = { ok: null, error: null, consulta: null };
    if (!runLogFileName) return r;
    const runId = runIdDe(runLogFileName);
    if (pfDetailRows.length > 0) {
      const lines = [PF_OUT_HEADERS.join(','), ...pfDetailRows.map((row) => PF_OUT_HEADERS.map((h) => csvEscape(row[h])).join(','))];
      r.ok = await d.guardarOutput(runId, 'ok', lines.join('\r\n'));
    }
    if (errorRows.length > 0) {
      r.error = await d.guardarOutput(runId, 'error', errorRows.map((row) => row.map(csvEscape).join(',')).join('\r\n'));
    }
    if (debinConsultaRows.length > 0) {
      const lines = [DEBIN_CONSULTA_HEADERS.join(','), ...debinConsultaRows.map((row) => DEBIN_CONSULTA_HEADERS.map((h) => csvEscape(row[h])).join(','))];
      const content = lines.join('\r\n');
      r.consulta = await d.guardarOutput(d.nuevoRunId(DEBIN_CONSULTAR_FLOW), 'ok', content);
      try {
        await d.registrarDbnConsultaArchivo(content);
      } catch (err) {
        c.avisos.push(`No se pudo registrar dbnconsulta en MariaDB: ${err.message}`);
      }
    }
    return r;
  }

  async function cerrarConArchivos(estado, textoFinal) {
    let guardados = '';
    try {
      const saved = await guardarArchivos();
      c.archivos = saved;
      const nombres = [saved.ok, saved.error, saved.consulta].filter(Boolean);
      if (nombres.length > 0) guardados = ` Guardado en files/: ${nombres.join(', ')}.`;
      if (runLogFileName) {
        const pasosOk = pfDetailRows.filter((r) => r.realizado === 's' && !r.repetida).length + debinDetailRows.filter((r) => r.realizado === 's').length;
        await d.appendRunSummary(runLogFileName, {
          flowName: flow.name, username: c.usuario, okFileName: saved.consulta || saved.ok, errorFileName: saved.error, pasosOk, pasosError: errorRows.length,
        });
      }
    } catch (err) {
      guardados = ` No se pudieron guardar los archivos de salida: ${err.message}`;
    }
    terminar(estado, textoFinal + guardados);
  }

  try {
    const rows = parseCsvText(c.csvText).slice(1);
    c.total = rows.length;
    if (rows.length === 0) {
      terminar('rechazada', 'El archivo CSV no tiene ninguna fila con datos (además del encabezado).');
      return c;
    }

    // Alta de PF: los sistemas 3, 4 y 5 tienen que estar abiertos en Sybase.
    if (esPf) {
      texto('Verificando que los sistemas estén abiertos en Sybase...');
      let estadoSistemas;
      try {
        estadoSistemas = await d.sistemasAbiertos();
      } catch (err) {
        terminar('rechazada', `No se procesó el archivo: no se pudo verificar que los sistemas estén abiertos en Sybase (${err.message})`);
        return c;
      }
      if (!estadoSistemas.abiertos) {
        terminar('rechazada', `No se procesó el archivo. ${estadoSistemas.motivo} No se ejecutó ninguna operación ni se generó ningún archivo de salida.`);
        return c;
      }
    }

    // Antiduplicado: lo que ya se procesó antes se bloquea sin llamar al banco, y en el
    // archivo de salida se informa con el resultado de la operación original.
    let duplicateOps = new Map();
    if (esPf || esDebin) {
      texto('Verificando operaciones ya procesadas...');
      try {
        if (esPf) {
          const dup = await d.duplicadosPf(rows.map((row) => ({ cuit: (row[0] || '').trim(), numeroComprobante: (row[4] || '').trim() })));
          duplicateOps = new Map(dup.map((x) => [`${x.cuit}|${x.numeroComprobante}`, x]));
        } else {
          const dup = await d.duplicadosDebin(rows.map((row) => ({ debitoCuit: (row[3] || '').trim(), idComprobante: (row[6] || '').trim() })));
          duplicateOps = new Map(dup.map((x) => [`${x.debitoCuit}|${x.idComprobante}`, x]));
        }
      } catch (err) {
        terminar('rechazada', `No se pudo verificar operaciones duplicadas, no se procesó el archivo por seguridad: ${err.message}`);
        return c;
      }
    }

    runLogFileName = d.nuevoRunLogFileName(flow);
    c.logFileName = runLogFileName;

    // Alta de PF: cuentas de todos los CUIT en una sola consulta a Sybase.
    let accountsByCuit = null;
    let pendientesPorCuenta = {};
    if (esPf) {
      texto('Buscando cuentas en Sybase para todos los CUIT del archivo...');
      try {
        accountsByCuit = await buscarCuentas(rows);
      } catch (err) {
        terminar('rechazada', 'Error buscando las cuentas en Sybase: ' + err.message);
        return c;
      }
      texto('Buscando débitos pendientes de las Cajas de Ahorro del archivo...');
      try {
        const cuentasCa = [...new Set([...accountsByCuit.values()].map((a) => a.cuecodSistema5).filter(Boolean))];
        pendientesPorCuenta = (await d.debitosPendientes(cuentasCa)).porCuenta || {};
      } catch (err) {
        terminar('rechazada', `No se procesó el archivo: no se pudieron consultar los débitos pendientes: ${err.message}`);
        return c;
      }
    }

    // DEBIN: límite diario por CUIT origen, moneda y destinatario.
    let transferidoHoyPorCuit = null;
    let limites = null;
    if (esDebin) {
      texto('Consultando límite diario de transferencias...');
      try {
        const cuits = [...new Set(rows.map((row) => (row[3] || '').trim()).filter(Boolean))];
        const info = await d.limitesDebin(cuits);
        limites = info.limites;
        transferidoHoyPorCuit = new Map();
        for (const cuit of cuits) {
          const porCuit = (info.acumulado || {})[cuit] || {};
          for (const moneda of ['ARS', 'USD']) {
            for (const destinatario of ['mismo', 'terceros']) {
              transferidoHoyPorCuit.set(transferidoHoyKey(cuit, moneda, destinatario), Number((porCuit[moneda] || {})[destinatario]) || 0);
            }
          }
        }
      } catch (err) {
        terminar('rechazada', 'Error consultando el límite diario de transferencias: ' + err.message);
        return c;
      }
    }

    // Operaciones hechas en esta misma corrida (clave -> resultado): una fila repetida
    // dentro del archivo no se vuelve a ejecutar y se informa con el resultado de la
    // primera.
    const hechasEnArchivo = new Map();
    const debinRepetidas = []; // { idMensajeOriginal } — se completan con la consulta final
    c.duplicadas = 0;
    const startedAt = ahora();
    for (let i = 0; i < rows.length; i++) {
      const rowNumber = i + 1;
      c.fila = rowNumber;
      const elapsedMs = ahora() - startedAt;
      let etaText = '';
      if (rowNumber > 1) {
        const remainingMs = (elapsedMs / (rowNumber - 1)) * (rows.length - rowNumber + 1);
        etaText = ` (transcurrido ${formatDurationShort(elapsedMs)}, restante estimado ~${formatDurationShort(remainingMs)})`;
      }
      texto(`Procesando fila ${rowNumber} de ${rows.length}...${etaText}`);

      const row = rows[i];
      const rowIdMensaje = generateIdMensaje(ahora());
      let rowEntries;
      let stepEntries = null;
      let expectedStepIndices = flow.steps.map((_, idx) => idx);

      // Fila repetida (ya procesada antes o más arriba en este archivo): no se ejecuta y
      // en el archivo de salida va el resultado de la operación original.
      if (row.length === flow.inputs.length && (esPf || esDebin)) {
        const clave = esPf ? `${(row[0] || '').trim()}|${(row[4] || '').trim()}` : `${(row[3] || '').trim()}|${(row[6] || '').trim()}`;
        const enBase = duplicateOps.get(clave);
        const enArchivo = hechasEnArchivo.get(clave);
        if (enBase || enArchivo) {
          const donde = enArchivo
            ? 'más arriba en este mismo archivo'
            : `antes${enBase.processedAt || enBase.ejecutadoEn ? ` (${String(enBase.processedAt || enBase.ejecutadoEn).slice(0, 19)}${enBase.processedBy ? `, ${enBase.processedBy}` : ''})` : ''}`;
          const que = esPf ? `Esta operación (CUIT ${row[0]}, comprobante ${row[4]})` : `Esta transferencia (CUIT origen ${row[3]}, comprobante ${row[6]})`;
          const aviso = `${que} ya se procesó ${donde}: no se vuelve a ejecutar y en el archivo de salida va el resultado original.`;
          if (esPf) {
            pfDetailRows.push({ ...(enArchivo || resultadoPfOriginal(row, enBase)), repetida: true });
          } else if (enArchivo) {
            debinRepetidas.push({ idMensajeOriginal: enArchivo });
          } else if (enBase.original) {
            debinConsultaRows.push({ ...vacioConsulta(), ...enBase.original });
          }
          c.duplicadas++;
          agregarLog([{ name: `Fila ${rowNumber} — Repetida`, status: 'Repetida', requestSummary: null, responseSummary: null, httpStatusCode: null, durationMs: 0, errorMessage: aviso }]);
          c.procesadas = rowNumber;
          await flushIncremental();
          continue;
        }
      }

      if (row.length !== flow.inputs.length) {
        rowEntries = [entradaError(`Fila ${rowNumber}`, `La fila tiene ${row.length} columna(s), se esperaban ${flow.inputs.length}.`)];
      } else {
        const inputs = {};
        flow.inputs.forEach((inputDef, idx) => {
          inputs[inputDef.variableName] = row[idx];
        });
        inputs.idMensajeGenerado = rowIdMensaje;

        let debinCbuError = null;
        if (esDebin) {
          const creditoCbu = (inputs.creditoCbu || '').trim();
          const debitoCbu = (inputs.debitoCbu || '').trim();
          if (!/^\d{22}$/.test(creditoCbu)) debinCbuError = `El CBU destino "${inputs.creditoCbu}" no tiene 22 dígitos numéricos.`;
          else if (!/^\d{22}$/.test(debitoCbu)) debinCbuError = `El CBU origen "${inputs.debitoCbu}" no tiene 22 dígitos numéricos.`;
          else {
            inputs.creditoBanco = creditoCbu.slice(0, 3);
            inputs.creditoSucursal = creditoCbu.slice(3, 7);
            inputs.debitoBanco = debitoCbu.slice(0, 3);
            inputs.debitoSucursal = debitoCbu.slice(3, 7);
            inputs.mismoTitular = (inputs.creditoCuit || '').trim() === (inputs.debitoCuit || '').trim() ? '1' : '0';
          }
        }

        let limiteDiarioError = null;
        if (!debinCbuError && esDebin) {
          const debitoCuit = (inputs.debitoCuit || '').trim();
          const moneda = normalizeMonedaCodigo(inputs.moneda);
          const destinatario = inputs.mismoTitular === '1' ? 'mismo' : 'terceros';
          const limitesMoneda = limites ? limites[moneda] : null;
          const limiteValor = limitesMoneda ? limitesMoneda[destinatario] : null;
          if (limiteValor != null) {
            const importeFila = Number(inputs.importe) || 0;
            const yaTransferido = transferidoHoyPorCuit.get(transferidoHoyKey(debitoCuit, moneda, destinatario)) || 0;
            if (yaTransferido + importeFila > limiteValor) {
              const destinatarioLabel = destinatario === 'mismo' ? 'mismo CUIT' : 'terceros';
              limiteDiarioError =
                `Límite diario de transferencias en ${moneda} a ${destinatarioLabel} superado para el CUIT ` +
                `${debitoCuit}: ya transfirió ${yaTransferido.toFixed(2)} hoy, esta fila (${importeFila.toFixed(2)}) ` +
                `superaría el límite de ${Number(limiteValor).toFixed(2)}.`;
            }
          }
        }

        let circuitoError = null;
        let runSoloAlta = false;
        if (esPf) {
          const circuito = (row[row.length - 1] || '').trim();
          if (circuito === '1') {
            runSoloAlta = true;
            expectedStepIndices = [flow.steps.length - 1];
          } else if (circuito !== '0') {
            circuitoError = `El campo Circuito debe ser 0 o 1 (vino "${row[row.length - 1]}").`;
          }
        }

        const duplicateError = null; // las repetidas se resuelven antes (ver arriba)

        let accountLookupError = null;
        if (!duplicateError && esPf) {
          const cuit = (row[0] || '').trim();
          const accounts = accountsByCuit.get(cuit);
          if (!accounts || !accounts.cuecodSistema5) {
            accountLookupError = `No se encontró cuenta de Caja de Ahorro (código de sistema 5) en Sybase para el CUIT ${cuit}.`;
          } else {
            inputs.cuecodSistema5 = accounts.cuecodSistema5;
            inputs.cuecodSistema4 = accounts.cuecodSistema4 || 'null';
          }
        }

        // Caja de Ahorro con débitos pendientes en IBS: la fila no se procesa.
        if (!duplicateError && !accountLookupError && esPf) {
          const pend = pendientesPorCuenta[String(parseInt(inputs.cuecodSistema5, 10))];
          if (pend && pend.n > 0) {
            const importe = (pend.importe / 100).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
            accountLookupError = `Caja de Ahorro ${inputs.cuecodSistema5} con débitos pendientes en IBS (${pend.n} por $ ${importe}): no se procesa.`;
          }
        }

        const errorPrevio = duplicateError || accountLookupError || circuitoError || debinCbuError || limiteDiarioError;
        if (errorPrevio) {
          rowEntries = [entradaError(`Fila ${rowNumber}`, errorPrevio, { isLimiteDiarioExceeded: !!limiteDiarioError && !duplicateError })];
        } else {
          try {
            const r = await d.runFlow(runSoloAlta ? PF_SOLO_ALTA_FLOW : flow.name, inputs, runLogFileName);
            rowEntries = r.log;
            stepEntries = rowEntries;
            runLogFileName = r.runLogFileName || runLogFileName;
          } catch (err) {
            rowEntries = [entradaError(`Fila ${rowNumber}`, err.message)];
          }
        }
      }

      const realStepEntries = stepEntries ? stepEntries.filter((entry) => !entry.isCompensationStep) : null;
      const compensationEntries = stepEntries ? stepEntries.filter((entry) => entry.isCompensationStep) : [];
      for (let s = 0; s < flow.steps.length; s++) {
        if (!expectedStepIndices.includes(s)) {
          stepCounts[s].skipped++;
          continue;
        }
        const entry = realStepEntries ? realStepEntries[expectedStepIndices.indexOf(s)] : null;
        if (entry && entry.status === 'Success') stepCounts[s].ok++;
        else {
          stepCounts[s].error++;
          const errorType = classifyStepErrorType(entry);
          stepCounts[s].errorTypes[errorType] = (stepCounts[s].errorTypes[errorType] || 0) + 1;
        }
      }
      if (compensationEntries.length > 0) {
        if (compensationEntries.every((entry) => entry && entry.status === 'Success')) contraasientoCounts.ok++;
        else contraasientoCounts.error++;
      }

      const rowFailed = rowEntries.some((entry) => entry.status !== 'Success');
      if (rowFailed && (esPf || esDebin)) {
        const failedEntry = rowEntries.find((entry) => entry.status !== 'Success' && entry.errorMessage);
        const rowErrorMessage = failedEntry
          ? failedEntry.isBusinessRejection && failedEntry.businessRejectionMessage ? failedEntry.businessRejectionMessage : failedEntry.errorMessage
          : '';
        errorRows.push([...row, rowIdMensaje, rowErrorMessage]);
      }

      // Alta de PF exitosa: fila del archivo OK y registro antiduplicado, acá mismo.
      if (realStepEntries && esPf) {
        const lastEntry = realStepEntries[realStepEntries.length - 1];
        if (lastEntry && lastEntry.status === 'Success' && lastEntry.responseSummary) {
          let output = [];
          try {
            const parsed = JSON.parse(lastEntry.responseSummary);
            output = Array.isArray(parsed.output) ? parsed.output : [];
          } catch (err) {
            output = [];
          }
          if (output.length > 0) {
            const capital = output.find((item) => item.funcion === 1);
            const interes = output.find((item) => item.funcion === 3);
            const otros = output.filter((item) => item.funcion !== 1 && item.funcion !== 3);
            const first = output[0];
            const detalle = {
              numeroComprobante: row[4], cuit: row[0], apellidoNombre: row[1],
              operacion: first.operacion, vencimiento: first.vencimiento, tem: first.tem, tna: first.tna, importeNeto: first.importeNeto,
              montoCapital: capital ? capital.monto : '', montoInteres: interes ? interes.monto : '',
              otros: otros.length > 0 ? otros.map((item) => `función ${item.funcion}: ${item.monto} (${item.accesorio})`).join(' | ') : '',
              idMensaje: rowIdMensaje, realizado: 's',
            };
            pfDetailRows.push(detalle);
            hechasEnArchivo.set(`${(row[0] || '').trim()}|${(row[4] || '').trim()}`, detalle);
            const rowCuit = (row[0] || '').trim();
            const rowAccounts = accountsByCuit ? accountsByCuit.get(rowCuit) : null;
            // La cuenta de PF recién creada se usa en las filas siguientes del mismo CUIT.
            if (rowAccounts && first.codigoCuenta != null && String(first.codigoCuenta) !== '') {
              rowAccounts.cuecodSistema4 = String(first.codigoCuenta);
            }
            const operationRecord = {
              cuit: rowCuit, numeroComprobante: (row[4] || '').trim(), idMensaje: rowIdMensaje,
              cajaAhorro: (rowAccounts && rowAccounts.cuecodSistema5) || '', importeNeto: first.importeNeto,
              fechaVencimiento: first.vencimiento, tipoCircuito: (row[row.length - 1] || '').trim(), pfPagado: false,
              apellidoNombre: (row[1] || '').trim(), monto: (row[2] || '').trim(), plazo: (row[3] || '').trim(),
              operacion: first.operacion, tna: first.tna,
              tem: first.tem, montoCapital: detalle.montoCapital, montoInteres: detalle.montoInteres, otros: detalle.otros,
            };
            successfulOperations.push(operationRecord);
            try {
              await d.registrarOperaciones([operationRecord]);
              operationRecord.registrada = true;
            } catch (err) {
              c.avisos.push(`No se pudo registrar el alta del comprobante ${operationRecord.numeroComprobante} (se reintenta al final): ${err.message}`);
            }
          }
        }
      }

      // DEBIN realizada: fila de detalle, acumulado del límite diario y registro en dbn_consulta.
      if (realStepEntries && esDebin) {
        const lastEntry = realStepEntries[realStepEntries.length - 1];
        if (lastEntry && lastEntry.status === 'Success' && lastEntry.responseSummary) {
          let respuesta = null;
          try {
            const parsed = JSON.parse(lastEntry.responseSummary);
            respuesta = (parsed.params && parsed.params.response && parsed.params.response.respuesta) || {};
          } catch (err) {
            respuesta = null;
          }
          if (respuesta) {
            debinDetailRows.push({
              creditoCuit: row[0] || '', creditoCbu: row[1] || '', creditoTitular: row[2] || '',
              debitoCuit: row[3] || '', debitoCbu: row[4] || '', debitoTitular: row[5] || '',
              idComprobante: row[6] || '', moneda: row[7] || '', importe: row[8] || '',
              codigoRespuesta: val(respuesta.codigo), descripcionRespuesta: val(respuesta.descripcion), idRespuesta: val(respuesta.id),
              idMensaje: rowIdMensaje, realizado: 's',
            });
            hechasEnArchivo.set(`${(row[3] || '').trim()}|${(row[6] || '').trim()}`, rowIdMensaje);
            if (transferidoHoyPorCuit) {
              const creditoCuit = (row[0] || '').trim();
              const debitoCuit = (row[3] || '').trim();
              const destinatario = creditoCuit === debitoCuit ? 'mismo' : 'terceros';
              const key = transferidoHoyKey(debitoCuit, row[7], destinatario);
              transferidoHoyPorCuit.set(key, (transferidoHoyPorCuit.get(key) || 0) + (Number(row[8]) || 0));
            }
            const pendingConsultaRow = {
              idMensaje: rowIdMensaje, idComprobante: row[6] || '', idOperacion: val(respuesta.id),
              creditoCuit: row[0] || '', creditoCbu: row[1] || '', creditoTitular: row[2] || '',
              debitoCuit: row[3] || '', debitoCbu: row[4] || '', debitoTitular: row[5] || '',
              moneda: row[7] || '', importe: row[8] || '',
              codigoRespuestaTransferencia: val(respuesta.codigo), descripcionRespuestaTransferencia: val(respuesta.descripcion),
              realizado: 's', errorConsulta: 'Consulta de estado pendiente',
            };
            for (const col of DEBIN_CONSULTA_COLUMNS) pendingConsultaRow[col] = '';
            await registrarConsulta(pendingConsultaRow);
          }
        }
      }

      if (rowFailed && esPf) {
        pfDetailRows.push({
          numeroComprobante: row[4] || '', cuit: row[0] || '', apellidoNombre: row[1] || '',
          operacion: '', vencimiento: '', tem: '', tna: '', importeNeto: '', montoCapital: '', montoInteres: '', otros: '',
          idMensaje: rowIdMensaje, realizado: 'n',
        });
      }

      if (rowFailed && esDebin) {
        debinDetailRows.push({
          creditoCuit: row[0] || '', creditoCbu: row[1] || '', creditoTitular: row[2] || '',
          debitoCuit: row[3] || '', debitoCbu: row[4] || '', debitoTitular: row[5] || '',
          idComprobante: row[6] || '', moneda: row[7] || '', importe: row[8] || '',
          codigoRespuesta: '', descripcionRespuesta: '', idRespuesta: '', idMensaje: rowIdMensaje, realizado: 'n',
        });
        const mismatchEntry = rowEntries.find((entry) => entry.isVariableMismatch);
        const businessRejectionEntry = rowEntries.find((entry) => entry.isBusinessRejection);
        const limiteDiarioEntry = rowEntries.find((entry) => entry.isLimiteDiarioExceeded);
        if (mismatchEntry || businessRejectionEntry || limiteDiarioEntry) {
          let codigoRespuestaTransferencia = '';
          let descripcionRespuestaTransferencia = '';
          if (businessRejectionEntry && businessRejectionEntry.responseSummary) {
            try {
              const parsed = JSON.parse(businessRejectionEntry.responseSummary);
              const respuesta = (parsed.params && parsed.params.response && parsed.params.response.respuesta) || {};
              codigoRespuestaTransferencia = val(respuesta.codigo);
              descripcionRespuestaTransferencia = val(respuesta.descripcion);
            } catch (err) {
              // Quedan en blanco.
            }
          }
          const consultaRow = {
            idMensaje: rowIdMensaje, idComprobante: row[6] || '', idOperacion: '',
            creditoCuit: row[0] || '', creditoCbu: row[1] || '', creditoTitular: row[2] || '',
            debitoCuit: row[3] || '', debitoCbu: row[4] || '', debitoTitular: row[5] || '',
            moneda: row[7] || '', importe: row[8] || '',
            codigoRespuestaTransferencia, descripcionRespuestaTransferencia, realizado: 'n', errorConsulta: '',
          };
          for (const col of DEBIN_CONSULTA_COLUMNS) consultaRow[col] = '';
          consultaRow.compradorCuentaCbu = row[4] || '';
          consultaRow.estadoCodigo = 'Error';
          consultaRow.estadoDescripcion = mismatchEntry
            ? 'El CUIT no coincide con el CBU Destino'
            : limiteDiarioEntry ? 'Transferencia no realizada, supera el limite diario' : businessRejectionEntry.businessRejectionMessage;
          debinConsultaRows.push(consultaRow);
          await registrarConsulta(consultaRow);
        }
      }

      agregarLog(rowEntries.map((entry) => ({ ...entry, name: `Fila ${rowNumber} — ${entry.name}` })));
      c.procesadas = rowNumber;
      c.filasOk = pfDetailRows.filter((r) => r.realizado === 's' && !r.repetida).length + debinDetailRows.filter((r) => r.realizado === 's').length;
      c.filasError = errorRows.length;
      await flushIncremental();
    }

    let doneText = `Listo: ${rows.length} fila(s) procesada(s) en ${formatDurationShort(ahora() - startedAt)}.`;

    // Las altas que no se pudieron registrar fila por fila se reintentan acá.
    const sinRegistrar = successfulOperations.filter((op) => !op.registrada);
    if (sinRegistrar.length > 0) {
      try {
        await d.registrarOperaciones(sinRegistrar);
      } catch (err) {
        c.avisos.push(`Atención: no se pudieron registrar ${sinRegistrar.length} alta(s) exitosa(s) para evitar duplicados en el futuro: ${err.message}`);
      }
    }

    // DEBIN: consulta de estado de cada transferencia realizada.
    if (esDebin) {
      const toQuery = debinDetailRows.filter((row) => row.realizado === 's' && row.idRespuesta);
      if (toQuery.length > 0) {
        for (let remaining = DEBIN_CONSULTA_DELAY_SECONDS; remaining > 0; remaining--) {
          texto(`Esperando ${remaining}s antes de consultar el estado de las transferencias...`);
          await sleep(1000);
        }
      }
      for (let i = 0; i < toQuery.length; i++) {
        const detailRow = toQuery[i];
        texto(`Consultando estado de transferencias (${i + 1} de ${toQuery.length})...`);
        const consultaRow = {
          idMensaje: detailRow.idMensaje, idComprobante: detailRow.idComprobante, idOperacion: detailRow.idRespuesta,
          creditoCuit: detailRow.creditoCuit || '', creditoCbu: detailRow.creditoCbu || '', creditoTitular: detailRow.creditoTitular || '',
          debitoCuit: detailRow.debitoCuit || '', debitoCbu: detailRow.debitoCbu || '', debitoTitular: detailRow.debitoTitular || '',
          moneda: detailRow.moneda || '', importe: detailRow.importe || '',
          codigoRespuestaTransferencia: detailRow.codigoRespuesta || '', descripcionRespuestaTransferencia: detailRow.descripcionRespuesta || '',
          realizado: 's', errorConsulta: '',
        };
        for (const col of DEBIN_CONSULTA_COLUMNS) consultaRow[col] = '';
        let clasificacion = 'sin-estado';
        for (let intento = 1; intento <= DEBIN_CONSULTA_MAX_INTENTOS; intento++) {
          consultaRow.errorConsulta = '';
          try {
            const r = await d.runFlow(DEBIN_CONSULTAR_FLOW, { idOperacion: detailRow.idRespuesta }, runLogFileName);
            runLogFileName = r.runLogFileName || runLogFileName;
            const lastEntry = r.log[r.log.length - 1];
            if (lastEntry && lastEntry.status === 'Success' && lastEntry.responseSummary) {
              Object.assign(consultaRow, extractDebinConsultaFields(JSON.parse(lastEntry.responseSummary)));
              clasificacion = clasificarEstadoDebin(consultaRow.estadoCodigo, consultaRow.estadoDescripcion);
            } else {
              consultaRow.errorConsulta = (lastEntry && lastEntry.errorMessage) || 'No se pudo consultar el estado de la transferencia.';
              clasificacion = 'sin-estado';
            }
          } catch (err) {
            consultaRow.errorConsulta = err.message;
            clasificacion = 'sin-estado';
          }
          if (clasificacion === 'aceptar' || clasificacion === 'rechazar') break;
          if (intento < DEBIN_CONSULTA_MAX_INTENTOS) {
            for (let remaining = DEBIN_CONSULTA_REINTENTO_SECONDS; remaining > 0; remaining--) {
              texto(`Transferencia ${i + 1} de ${toQuery.length}: estado ${consultaRow.estadoCodigo || 'sin definir'}, reconsultando en ${remaining}s (intento ${intento} de ${DEBIN_CONSULTA_MAX_INTENTOS})...`);
              await sleep(1000);
            }
          }
        }
        if (clasificacion === 'rechazar') {
          consultaRow.realizado = 'n';
          detailRow.realizado = 'n';
        } else if (clasificacion === 'intermedio' && !consultaRow.errorConsulta) {
          consultaRow.errorConsulta = `Estado ${consultaRow.estadoCodigo} sin resolver tras ${DEBIN_CONSULTA_MAX_INTENTOS} consultas`;
        }
        debinConsultaRows.push(consultaRow);
        await registrarConsulta(consultaRow);
      }
      for (const rep of debinRepetidas) {
        const original = debinConsultaRows.find((x) => x.idMensaje === rep.idMensajeOriginal);
        if (original) debinConsultaRows.push({ ...original });
      }
      c.filasOk = debinDetailRows.filter((r) => r.realizado === 's').length;
    }

    await cerrarConArchivos('terminada', doneText);
  } catch (err) {
    await cerrarConArchivos('error', `La corrida se cortó por un error: ${err.message}.`);
  }
  return c;

  function vacioConsulta() {
    const fila = {};
    for (const h of DEBIN_CONSULTA_HEADERS) fila[h] = '';
    return fila;
  }

  // Resultado de un alta ya registrada (operaciones_procesadas), en el formato de la fila
  // del archivo OK. Capital e interés, si el registro es anterior a guardarlos, salen
  // del monto pedido y del importe neto.
  function resultadoPfOriginal(row, o) {
    const neto = Number(o.importeNeto);
    const monto = Number(o.monto);
    const interes = o.montoInteres || (Number.isFinite(neto) && Number.isFinite(monto) && o.importeNeto !== '' && o.monto !== '' ? String(Math.round((neto - monto) * 100) / 100) : '');
    return {
      numeroComprobante: row[4], cuit: row[0], apellidoNombre: row[1],
      operacion: o.operacion || '', vencimiento: o.fechaVencimiento || '', tem: o.tem || '', tna: o.tna || '', importeNeto: o.importeNeto || '',
      montoCapital: o.montoCapital || o.monto || '', montoInteres: interes, otros: o.otros || '',
      idMensaje: o.idMensaje || '', realizado: 's',
    };
  }

  async function registrarConsulta(row) {
    try {
      await d.registrarDbnConsulta([row]);
    } catch (err) {
      // El guardado final de dbnconsulta la vuelve a registrar.
    }
  }

  async function buscarCuentas(rows) {
    const cuits = new Set();
    for (const row of rows) {
      const cuit = (row[0] || '').trim();
      if (!cuit) continue;
      if (!/^\d+$/.test(cuit)) throw new Error(`El CUIT "${cuit}" tiene caracteres no numéricos — no se puede armar la consulta a Sybase.`);
      cuits.add(cuit);
    }
    const accounts = new Map();
    if (cuits.size === 0) return accounts;
    const r = await d.runFlow(RECUPERA_CUENTAS_FLOW, { nrodoc: [...cuits].join(',') }, runLogFileName);
    runLogFileName = r.runLogFileName || runLogFileName;
    const lastEntry = r.log[r.log.length - 1];
    if (!lastEntry || lastEntry.status !== 'Success' || !lastEntry.responseSummary) {
      throw new Error('No se pudo buscar las cuentas en Sybase para los CUIT del archivo: ' + (lastEntry ? lastEntry.errorMessage : 'sin respuesta'));
    }
    const parsed = JSON.parse(lastEntry.responseSummary);
    for (const sqlRow of Array.isArray(parsed.rows) ? parsed.rows : []) {
      const cuit = String(sqlRow.nrodoc);
      if (!accounts.has(cuit)) accounts.set(cuit, {});
      const entry = accounts.get(cuit);
      const sistcod = String(sqlRow.sistcod);
      if (sistcod === '5') entry.cuecodSistema5 = sqlRow.cuecod == null ? '' : String(sqlRow.cuecod);
      else if (sistcod === '4') entry.cuecodSistema4 = sqlRow.cuecod == null ? '' : String(sqlRow.cuecod);
    }
    return accounts;
  }
}

const FLOWS_SERVIDOR = [PF_FLOW, DEBIN_FLOW];

module.exports = {
  ejecutar, parseCsvText, parseCsvLine, csvEscape, clasificarEstadoDebin, extractDebinConsultaFields, generateIdMensaje,
  FLOWS_SERVIDOR, PF_FLOW, DEBIN_FLOW, PF_OUT_HEADERS, DEBIN_CONSULTA_HEADERS,
};
