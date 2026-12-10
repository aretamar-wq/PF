'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const ajuste = require('../lib/ajusteConciliacion');

const FLOW = require(path.join(__dirname, '..', '..', 'Flows', 'ajuste-conciliacion-fx-files.json'));
const ENC = 'Tipo;Operación;Comprobante;Movimiento;Titular;Cuenta;CUIT;Moneda;Fecha;Importe;Usuario;Estado BankService;Detalle';
const fila = (tipo, comp, mov, cuenta, moneda, importe) => `${tipo};Venta (25034/25035);${comp};${mov};CLIENTE "PRUEBA";${cuenta};20999999990;${moneda};04/12/2026;${importe};;COMPLETED;detalle`;
const FALTA = 'Falta el débito 25034 o el crédito 25035';

function deps(over = {}) {
  const r = { llamadas: [], registrados: [], sql: [], archivos: {}, lineas: { ok: [], error: [] } };
  r.d = {
    sistemasAbiertos: async () => ({ abiertos: true }),
    querySybase: async (sql) => {
      r.sql.push(sql);
      if (sql.includes('tgt_transaccion') && !sql.includes('tgl_deb_pendientes')) {
        return [{ sistcod: '5', trancod: '7369', movcod: '25034', tipofunc: '0' }, { sistcod: '5', trancod: '7368', movcod: '25035', tipofunc: '1' }];
      }
      if (sql.includes('tgl_movimientos')) return [{ comnro: '700', movcod: '25035', moncod: '2', cuecod: '5001' }];
      return [];
    },
    ajustesHechos: async () => ['800|25035|USD'],
    registrarAjuste: async (x) => r.registrados.push(x),
    runFlow: async (nombre, inputs) => {
      r.llamadas.push({ nombre, inputs });
      return { log: [{ name: '1. Débito/Crédito en cuenta', status: 'Success' }], runLogFileName: 'http/101220261200000001-Ajuste-FX.log' };
    },
    appendOutput: async (runId, variant, header, line) => r.lineas[variant].push(line),
    guardarOutput: async (runId, variant, content) => { const n = `${runId}${variant === 'error' ? '-error' : ''}.csv`; r.archivos[n] = content; return n; },
    appendRunSummary: async () => {},
    nuevoRunLogFileName: () => 'http/101220261200000001-Ajuste-FX.log',
    ...over,
  };
  return r;
}
const corrida = (csvText) => ({ id: 'a1', flow: FLOW, usuario: 'tester', csvText, estado: 'en_curso', log: [], avisos: [] });

test('ajuste de conciliación: ejecuta solo los faltantes válidos, con el movimiento como transacción', async () => {
  const csv = ['﻿' + ENC,
    fila(FALTA, '600', '25035', '5001', 'USD', '295,74'), // crédito OK
    fila(FALTA, '601', '25035', '5001 / 5002', 'ARS', '96900,00'), // cuenta ambigua
    fila('Débito pendiente', '602', '25034', '5003', 'ARS', '100,00'), // no es un faltante
    fila(FALTA, '700', '25035', '5001', 'USD', '10,00'), // ya está en IBS
    fila(FALTA, '800', '25035', '5001', 'USD', '10,00'), // ajuste ya hecho
    fila(FALTA, '600', '25035', '5001', 'USD', '295,74'), // repetida en el archivo
    fila('COMPLETED sin registro en IBS', '603', '25034', '5004', 'ARS', '1.640.000,00'), // débito OK
  ].join('\r\n');
  const r = deps();
  const c = await ajuste.ejecutar(corrida(csv), r.d);
  assert.strictEqual(c.estado, 'terminada');
  assert.deepStrictEqual([c.total, c.filasOk, c.filasError], [7, 2, 5]);
  assert.deepStrictEqual(r.llamadas.map((x) => [x.inputs.ajusteComprobante, x.inputs.ajusteTransaccion, x.inputs.ajusteSistema, x.inputs.ajusteMoneda, x.inputs.ajusteImporte, x.inputs.ajusteFecha, x.inputs.ajusteCuenta]), [
    ['600', '25035', '5', '2', '295.74', '2026-12-04', '5001'],
    ['603', '25034', '5', '0', '1640000.00', '2026-12-04', '5004'],
  ]);
  // Sin comillas en los renglones (el body es JSON).
  assert.strictEqual(r.llamadas[0].inputs.ajusteRenglon2, 'Nom.: CLIENTE PRUEBA');
  assert.strictEqual(r.llamadas[0].inputs.ajusteRenglon1, 'Benef.: CUIL Nro.: 20999999990');
  assert.strictEqual(r.llamadas[1].inputs.ajusteRenglon1, 'Orig.: CUIL Nro.: 20999999990');
  assert.deepStrictEqual(r.registrados.map((x) => `${x.comprobante}|${x.movcod}|${x.moneda}`), ['600|25035|USD', '603|25034|ARS']);
  const motivos = r.lineas.error.map((l) => l.split(',').pop());
  assert.strictEqual(motivos.length, 5);
  assert.match(r.lineas.error.join('\n'), /ambigua/);
  assert.match(r.lineas.error.join('\n'), /no es un movimiento faltante/);
  assert.match(r.lineas.error.join('\n'), /ya está en IBS/);
  assert.match(r.lineas.error.join('\n'), /ya se hizo antes/);
  assert.match(r.lineas.error.join('\n'), /repetida en el archivo/);
  assert.match(r.archivos['101220261200000001-Ajuste-FX.csv'], /^comprobante,movimiento,tipoMovimiento/);
});

test('ajuste de conciliación: con los sistemas cerrados no se ejecuta nada', async () => {
  const r = deps({ sistemasAbiertos: async () => ({ abiertos: false, motivo: 'Los sistemas no están abiertos en Sybase: 5 Caja de Ahorro (estado 20).' }) });
  const c = await ajuste.ejecutar(corrida([ENC, fila(FALTA, '600', '25035', '5001', 'USD', '1,00')].join('\n')), r.d);
  assert.strictEqual(c.estado, 'rechazada');
  assert.deepStrictEqual([r.llamadas.length, Object.keys(r.archivos).length], [0, 0]);
});

test('ajuste de conciliación: importes y fechas', () => {
  assert.deepStrictEqual(['295,74', '1.640.000,00', '2500.5', '0,00', 'x'].map(ajuste.importeApi), ['295.74', '1640000.00', '2500.50', null, null]);
  assert.deepStrictEqual([ajuste.fechaIso('04/12/2026'), ajuste.fechaIso('2026-12-04')], ['2026-12-04', null]);
});

test('ajuste de Loop: débito en la Caja de Ahorro y crédito en la Cuenta Corriente de la moneda', async () => {
  const FLOW_LOOP = require(path.join(__dirname, '..', '..', 'Flows', 'ajuste-conciliacion-loop-files.json'));
  const r = deps({
    querySybase: async (sql) => {
      r.sql.push(sql);
      if (sql.includes('tgt_transaccion') && !sql.includes('tgl_deb_pendientes')) {
        return [
          { sistcod: '5', trancod: '7001', movcod: '25030', tipofunc: '0' }, { sistcod: '3', trancod: '7002', movcod: '25031', tipofunc: '1' },
          { sistcod: '5', trancod: '7003', movcod: '25032', tipofunc: '0' }, { sistcod: '3', trancod: '7004', movcod: '25033', tipofunc: '1' },
        ];
      }
      return [];
    },
    ajustesHechos: async () => [],
  });
  const loopFila = (tipo, comp, mov, cuenta, moneda, importe) => `${tipo};Loop;${comp};${mov};;${cuenta};20999999990;${moneda};04/12/2026;${importe};;APPROVED;x`;
  const csv = [ENC,
    loopFila('Falta el crédito 25031', '900', '25031', '11000492', 'ARS', '1000,00'),
    loopFila('APPROVED sin registro en IBS', '901', '25030', '5005', 'USD', '10,00'),
    loopFila('APPROVED sin registro en IBS', '901', '25031', '11000493', 'USD', '10,00'),
    loopFila('Falta el crédito 25033 (25032-25033)', '902', '25033', '11000565', 'ARS', '50,00'),
    loopFila('Falta el crédito 25031', '903', '25031', '11000493', 'ARS', '1,00'), // cuenta de la otra moneda
    loopFila('Débito manual', '904', '25030', '5005', 'ARS', '1,00'), // no ajustable
  ].join('\n');
  const c = await ajuste.ejecutar({ id: 'l1', flow: FLOW_LOOP, usuario: 'tester', csvText: csv, estado: 'en_curso', log: [], avisos: [] }, r.d);
  assert.strictEqual(c.estado, 'terminada');
  assert.deepStrictEqual(r.llamadas.map((x) => [x.inputs.ajusteComprobante, x.inputs.ajusteSistema, x.inputs.ajusteTransaccion, x.inputs.ajusteCuenta, x.inputs.ajusteMoneda]), [
    ['900', '3', '25031', '11000492', '0'],
    ['901', '5', '25030', '5005', '2'],
    ['901', '3', '25031', '11000493', '2'],
    ['902', '3', '25033', '11000565', '0'],
  ]);
  assert.match(r.lineas.error.join('\n'), /El 25031 en ARS va en la cuenta 11000492 y la fila dice 11000493/);
  assert.match(r.lineas.error.join('\n'), /no es un movimiento faltante/);
});

test('ajuste FX: renglones de 25001 a 25006 como los del proceso (cliente o Cocos según el movimiento)', async () => {
  const r = deps({
    querySybase: async (sql) => {
      if (sql.includes('tgt_transaccion') && !sql.includes('tgl_deb_pendientes')) {
        return ['25001', '25006'].map((m) => ({ sistcod: '3', trancod: m, movcod: m, tipofunc: '1' }))
          .concat(['25002', '25003', '25004', '25005'].map((m) => ({ sistcod: '5', trancod: m, movcod: m, tipofunc: '1' })));
      }
      return [];
    },
    ajustesHechos: async () => [],
    clientesFx: async () => new Map([['99874', { cuit: '20999999990', nombre: 'CLIENTE PRUEBA' }]]),
  });
  const filaFx = (mov, titular, cuenta, cuit, moneda, importe) => `Faltan movimientos en IBS;Venta de USD;99874;${mov};${titular};${cuenta};${cuit};${moneda};10/12/2026;${importe};;COMPLETED;x`;
  const csv = [ENC,
    filaFx('25001', 'Cocos Capital S.A.', '11000524', '30708424478', 'ARS', '20000,00'),
    filaFx('25002', 'CLIENTE PRUEBA', '5001', '20999999990', 'ARS', '20000,00'),
    filaFx('25003', 'CLIENTE PRUEBA', '5001', '20999999990', 'ARS', '20000,00'),
    filaFx('25004', 'CLIENTE PRUEBA', '5002', '20999999990', 'USD', '12,19'),
    filaFx('25005', 'CLIENTE PRUEBA', '5002', '20999999990', 'USD', '12,19'),
    filaFx('25006', 'Cocos Capital S.A.', '11000525', '30708424478', 'USD', '12,19'),
  ].join('\n');
  const c = await ajuste.ejecutar(corrida(csv), r.d);
  assert.strictEqual(c.filasOk, 6);
  assert.deepStrictEqual(r.llamadas.map((x) => [x.inputs.ajusteTransaccion, x.inputs.ajusteRenglon1, x.inputs.ajusteRenglon2]), [
    ['25001', 'Benef: CUIL Nro.: 20999999990', 'Nom.: CLIENTE PRUEBA'],
    ['25002', 'Orig.: CUIT Nro.: 30708424478', 'Nom.: COCOS CAPITAL S.A'],
    ['25003', 'Benef: CUIL Nro.: 20999999990', 'Nom.: CLIENTE PRUEBA'],
    ['25004', 'Orig.: CUIL Nro.: 20999999990', 'Nom.: CLIENTE PRUEBA'],
    ['25005', 'Benef: CUIT Nro.: 30708424478', 'Nom.: COCOS CAPITAL S.A'],
    ['25006', 'Orig.: CUIL Nro.: 20999999990', 'Nom.: CLIENTE PRUEBA'],
  ]);
});
