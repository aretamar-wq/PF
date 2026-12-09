'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const corridaCsv = require('../lib/corridaCsv');

const leerFlow = (archivo) => require(path.join(__dirname, '..', '..', 'Flows', archivo));
const FLOW_PF = leerFlow('plazo-fijo-cocos-files-sql.json');
const FLOW_DEBIN = leerFlow('transferencia-debin-files.json');

const ok = (name, responseSummary = '{}') => ({ name, status: 'Success', responseSummary, httpStatusCode: 200, durationMs: 1 });
const altaOk = (operacion, codigoCuenta = '9001') => ok('3. Alta de Plazo Fijo', JSON.stringify({ output: [
  { funcion: 1, monto: 1000, operacion, vencimiento: '08/01/2027', tem: 1.97, tna: 24, importeNeto: 1019.73, codigoCuenta },
  { funcion: 3, monto: 19.73, operacion, vencimiento: '08/01/2027', tem: 1.97, tna: 24, importeNeto: 1019.73, codigoCuenta },
] }));

// Dependencias falsas: registran lo que se llama.
function deps(over = {}) {
  const r = { llamadas: [], registradas: [], consultas: [], lineas: { ok: [], error: [] }, archivos: {}, resumen: null };
  r.d = {
    runFlow: async (nombre, inputs, logName) => {
      r.llamadas.push({ nombre, inputs });
      if (nombre === 'Recupera cuentas (SQL)') {
        return { log: [ok('sql', JSON.stringify({ rows: [{ nrodoc: '20000000001', sistcod: '5', cuecod: '111' }, { nrodoc: '20000000002', sistcod: '5', cuecod: '222' }] }))], runLogFileName: logName };
      }
      if (nombre === 'Alta de Plazo Fijos - File') return { log: [ok('1'), ok('2'), altaOk(5000 + r.llamadas.length)], runLogFileName: logName };
      if (nombre === 'Alta de Plazo Fijo (solo)') return { log: [altaOk(5000 + r.llamadas.length, '9002')], runLogFileName: logName };
      if (nombre === 'Transferencia DEBIN - File') {
        return { log: [ok('1'), ok('2', JSON.stringify({ params: { response: { respuesta: { codigo: '00', descripcion: 'OK', id: 'OP1' } } } }))], runLogFileName: logName };
      }
      if (nombre === 'Consulta DEBIN (solo)') {
        return { log: [ok('consulta', JSON.stringify({ params: { response: { operacion: { estado: { codigo: 'ACREDITADO', descripcion: '0600' } } } } }))], runLogFileName: logName };
      }
      throw new Error(`flow inesperado ${nombre}`);
    },
    sistemasAbiertos: async () => ({ abiertos: true }),
    debitosPendientes: async () => ({ porCuenta: { 222: { n: 2, importe: 150000 } } }),
    duplicadosPf: async () => [],
    duplicadosDebin: async () => [],
    limitesDebin: async () => ({ limites: { ARS: { mismo: null, terceros: null }, USD: { mismo: null, terceros: null } }, acumulado: {} }),
    registrarOperaciones: async (ops) => r.registradas.push(...ops),
    registrarDbnConsulta: async (rows) => r.consultas.push(...rows),
    appendOutput: async (runId, variant, header, line) => r.lineas[variant].push(line),
    guardarOutput: async (runId, variant, content) => {
      const nombre = `${runId}${variant === 'error' ? '-error' : ''}.csv`;
      r.archivos[nombre] = content;
      return nombre;
    },
    registrarDbnConsultaArchivo: async () => {},
    appendRunSummary: async (logName, summary) => {
      r.resumen = summary;
    },
    nuevoRunLogFileName: () => 'http/091220260624280883-Alta-PF.log',
    nuevoRunId: () => '091220260624280884-consulta-debin-solo',
    sleep: async () => {},
    ...over,
  };
  return r;
}

const corrida = (flow, csvText) => ({ id: 'c1', flow, usuario: 'tester', csvText, estado: 'en_curso', log: [], avisos: [] });
const CSV_PF = [
  'cuit,nombre,monto,plazo,comprobante,circuito',
  '20000000001,"PEREZ, JUAN",1000,30,101,0',
  '20000000002,"GOMEZ, ANA",1000,30,102,0',
  '20000000001,"PEREZ, JUAN",1000,30,103,1',
].join('\n');

test('corrida de alta de PF en el servidor: registra cada alta y guarda los archivos', async () => {
  const r = deps();
  const c = await corridaCsv.ejecutar(corrida(FLOW_PF, CSV_PF), r.d);
  assert.strictEqual(c.estado, 'terminada');
  assert.deepStrictEqual([c.total, c.procesadas, c.filasOk, c.filasError], [3, 3, 2, 1]);
  // La fila 102 tiene la Caja de Ahorro con débitos pendientes: no llama al banco.
  const altas = r.llamadas.filter((x) => x.nombre !== 'Recupera cuentas (SQL)');
  assert.deepStrictEqual(altas.map((x) => [x.nombre, x.inputs.numeroComprobante]), [['Alta de Plazo Fijos - File', '101'], ['Alta de Plazo Fijo (solo)', '103']]);
  // La segunda alta del mismo CUIT usa la cuenta de PF creada por la primera.
  assert.strictEqual(altas[1].inputs.cuecodSistema4, '9001');
  assert.deepStrictEqual(r.registradas.map((o) => [o.numeroComprobante, o.cajaAhorro, o.tipoCircuito]), [['101', '111', '0'], ['103', '111', '1']]);
  // Archivo OK fila por fila (3 filas) y de error con la 102.
  assert.strictEqual(r.lineas.ok.length, 3);
  assert.strictEqual(r.lineas.error.length, 1);
  assert.match(r.lineas.error[0], /^20000000002,"GOMEZ, ANA",1000,30,102,0,PFC\d{17},"Caja de Ahorro 222 con débitos pendientes en IBS \(2 por \$ 1\.500,00\): no se procesa\."$/);
  assert.deepStrictEqual(Object.keys(r.archivos).sort(), ['091220260624280883-Alta-PF-error.csv', '091220260624280883-Alta-PF.csv']);
  assert.match(r.archivos['091220260624280883-Alta-PF.csv'], /^numeroComprobante,cuit,apellidoNombre,operacion/);
  assert.deepStrictEqual([r.resumen.pasosOk, r.resumen.pasosError], [2, 1]);
  assert.deepStrictEqual(c.stepCounts.map((s) => [s.ok, s.error, s.skipped]), [[1, 1, 1], [1, 1, 1], [2, 1, 0]]);
  // IdMensaje distinto en cada fila.
  assert.strictEqual(new Set(r.lineas.ok.map((l) => l.split(',').slice(-2)[0])).size, 3);
});

test('corrida de alta de PF: con los sistemas cerrados no se procesa nada ni se generan archivos', async () => {
  const r = deps({ sistemasAbiertos: async () => ({ abiertos: false, motivo: 'Los sistemas no están abiertos en Sybase: 4 Plazo Fijo (estado 20).' }) });
  const c = await corridaCsv.ejecutar(corrida(FLOW_PF, CSV_PF), r.d);
  assert.strictEqual(c.estado, 'rechazada');
  assert.match(c.texto, /4 Plazo Fijo \(estado 20\)/);
  assert.deepStrictEqual([r.llamadas.length, Object.keys(r.archivos).length, r.lineas.ok.length], [0, 0, 0]);
});

test('corrida de alta de PF: un error en el medio igual guarda lo procesado', async () => {
  let n = 0;
  const r = deps();
  const runFlow = r.d.runFlow;
  r.d.runFlow = async (nombre, inputs, logName) => {
    if (nombre !== 'Recupera cuentas (SQL)' && ++n === 2) throw new Error('se cayó la red');
    return runFlow(nombre, inputs, logName);
  };
  r.d.debitosPendientes = async () => ({ porCuenta: {} });
  const c = await corridaCsv.ejecutar(corrida(FLOW_PF, CSV_PF), r.d);
  assert.strictEqual(c.estado, 'terminada'); // un error de una fila no corta el archivo
  assert.deepStrictEqual([c.filasOk, c.filasError], [2, 1]);
  assert.match(r.lineas.error[0], /se cayó la red$/);
});

test('corrida de DEBIN en el servidor: transfiere, consulta el estado y registra en dbn_consulta', async () => {
  const r = deps();
  const csv = [
    'h1,h2,h3,h4,h5,h6,h7,h8,h9',
    `20000000001,${'1'.repeat(22)},DESTINO,20000000009,${'2'.repeat(22)},ORIGEN,C1,032,100`,
    `20000000001,123,DESTINO,20000000009,${'2'.repeat(22)},ORIGEN,C2,032,100`,
  ].join('\n');
  const c = await corridaCsv.ejecutar(corrida(FLOW_DEBIN, csv), r.d);
  assert.strictEqual(c.estado, 'terminada');
  assert.deepStrictEqual(r.llamadas.map((x) => x.nombre), ['Transferencia DEBIN - File', 'Consulta DEBIN (solo)']);
  // Registro inmediato (consulta pendiente) y el definitivo después de consultar.
  assert.deepStrictEqual(r.consultas.map((x) => [x.idComprobante, x.realizado, x.errorConsulta, x.estadoCodigo]), [
    ['C1', 's', 'Consulta de estado pendiente', ''], ['C1', 's', '', 'ACREDITADO'],
  ]);
  assert.strictEqual(r.lineas.error.length, 1); // CBU inválido
  assert.deepStrictEqual(Object.keys(r.archivos).sort(), ['091220260624280883-Alta-PF-error.csv', '091220260624280884-consulta-debin-solo.csv']);
});

test('parseCsvText: comillas, BOM y líneas vacías', () => {
  assert.deepStrictEqual(corridaCsv.parseCsvText('﻿a,b\r\n\r\n1,"X, Y"\n'), [['a', 'b'], ['1', 'X, Y']]);
});
