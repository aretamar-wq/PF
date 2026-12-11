'use strict';
const test = require('node:test');
const assert = require('node:assert');
const config = require('../../lib/fx/config');
const bs = require('../../lib/fx/bankservice');
const { conciliar, TIPOS } = require('../../lib/fx/conciliar');
const calculo = require('../../../wwwroot/fx-calculo');
const { generarReporte } = require('../../lib/fx/reporte');

const COLS = ['id', 'status', 'side', 'pair', 'currency', 'amount', 'counterCurrency', 'counterAmount', 'price', 'receiptNumber', 'ticketNumber', 'failReason', 'failureCategory', 'createdAt', 'confirmedAt', 'settlementDate', 'customerCUIT', 'customerFullName'];
const filaCsv = (o) => COLS.map((c) => (o[c] == null ? '' : String(o[c]).includes(',') ? `"${o[c]}"` : o[c])).join(',');
const orden = (id, extra = {}) => ({ id, status: 'COMPLETED', side: 'BUY', pair: 'USD/ARS', currency: 'ARS', amount: '16000', counterCurrency: 'USD', counterAmount: '10', price: '1600', receiptNumber: id.replace(/\D/g, ''), createdAt: '2026-11-04T13:00:00.000Z', confirmedAt: '2026-11-04T13:00:01.000Z', settlementDate: '2026-11-04', customerCUIT: '20111111112', customerFullName: 'PEREZ, JUAN', ...extra });

test('leerArchivo: importes por moneda, hora de Argentina y rechazos', () => {
  const csv = [COLS.join(','), filaCsv(orden('fxo_100')), filaCsv(orden('fxo_101', { side: 'SELL', currency: 'USD', amount: '10', counterCurrency: 'ARS', counterAmount: '15000' })),
    filaCsv(orden('fxo_102', { receiptNumber: '' })), filaCsv(orden('fxo_x', { status: 'FAILED', receiptNumber: '', failReason: 'Saldo insuficiente' })), filaCsv(orden('fxo_103', { side: 'XX' }))].join('\n');
  const r = bs.leerArchivo('fx.csv', csv);
  assert.strictEqual(r.filas.length, 3);
  const [compra, venta, fallida] = r.filas;
  assert.deepStrictEqual([compra.ars, compra.usd, compra.creada, compra.fechaOperacion], [1600000, 1000, '2026-11-04 10:00:00', '2026-11-04']);
  assert.deepStrictEqual([venta.ars, venta.usd], [1500000, 1000]);
  assert.strictEqual(fallida.status, 'FAILED');
  assert.deepStrictEqual(r.rechazadas.map((x) => x.motivo), ['orden COMPLETED sin receiptNumber', "side desconocido 'XX'"]);
  assert.throws(() => bs.leerArchivo('x.csv', 'id,status\n1,COMPLETED'), /faltan columnas/);
});

test('decidir: un estado final no cambia', () => {
  const f = { comprobante: '1', status: 'FAILED', side: 'BUY', ars: 100, usd: 1, fechaOperacion: '2026-11-04', cuit: '', failReason: '' };
  assert.strictEqual(bs.decidir(f, null), 'insertar');
  const e = { comprobante: '1', status: 'COMPLETED', side: 'BUY', ars: '1.00', usd: '0.01', fecha_operacion: '2026-11-04', customer_cuit: '', fail_reason: '' };
  assert.strictEqual(bs.decidir(f, e), 'conflicto');
  assert.strictEqual(bs.decidir({ ...f, status: 'COMPLETED' }, e), 'sin-cambios');
  assert.strictEqual(bs.decidir({ ...f, status: 'COMPLETED' }, { ...e, status: 'PENDING_SETTLEMENT' }), 'actualizar');
});

// Movimientos de IBS de una orden (los 6 de su lado), con importes en centavos.
const movsDe = (comp, lado, ars, usd, { menos = [], fecha = '2026-11-04', usuario = '123123123' } = {}) =>
  config.lados.find((l) => l.lado === lado).movs.filter((m) => !menos.includes(m.cod))
    .map((m) => ({ usuario, sistcod: '5', moncod: m.moneda === 'USD' ? '2' : '0', cuecod: m.cuentaFija || (m.moneda === 'USD' ? '5002' : '5000'), fecha, comprobante: comp, movcod: m.cod, signo: 1, importe: m.moneda === 'USD' ? usd : ars }));
const o = (comprobante, extra = {}) => ({ id: `fxo_${comprobante}`, comprobante, status: 'COMPLETED', side: 'BUY', ars: 1600000, usd: 1000, creada: '2026-11-04 10:00:00', fecha: '2026-11-04', cuit: '20111111112', failReason: '', ...extra });

function escenario() {
  const ordenes = [o('10'), o('11'), o('12'), o('13'), o('14', { side: 'SELL' }), o('', { id: 'fxo_f', status: 'FAILED' }), o('16', { status: 'PENDING_SETTLEMENT' }), o('99')];
  const movimientos = [
    ...movsDe('10', 'BUY', 1600000, 1000),
    ...movsDe('11', 'BUY', 1600000, 1000, { menos: ['25003'] }), // 25003 en pendientes
    ...movsDe('12', 'BUY', 1600000, 1000, { menos: ['25003'] }), // falta 25003
    ...movsDe('13', 'BUY', 1600000, 1000), ...movsDe('13', 'BUY', 1600000, 1000).filter((m) => m.movcod === '25002'), // duplicado
    ...movsDe('14', 'SELL', 1600000, 999), // importe USD distinto
    ...movsDe('16', 'BUY', 1600000, 1000), // orden no COMPLETED con movimientos
    ...movsDe('20', 'BUY', 100, 1, { usuario: '29318967' }), // sin orden y manual
  ];
  const pendientes = [
    { moncod: '0', cuecod: '5000', comprobante: '11', movcod: '25003', importe: 1600000, fechaOrigen: '2026-11-04', motivo: 'Venta de moneda extranjera' },
    { moncod: '0', cuecod: '6000', comprobante: '77', movcod: '25003', importe: 500, fechaOrigen: '2026-11-03', motivo: 'x' },
  ];
  return conciliar({ movimientos, pendientes, ordenes, config });
}

test('conciliar: clases de órdenes y excepciones', () => {
  const r = escenario();
  const clase = Object.fromEntries(r.ordenes.map((x) => [x.id, x.clase]));
  assert.deepStrictEqual(clase, { fxo_10: 'completa', fxo_11: 'pendiente', fxo_12: 'incompleta', fxo_13: 'completa', fxo_14: 'completa', fxo_f: '', fxo_16: 'noCompletadaEnIbs', fxo_99: 'extra' });
  // La 99 no tiene 25001-25012: es BUY del cliente: va en IBS - FX Venta (25034 - 25035), por contabilizar.
  assert.strictEqual(r.ordenes.find((x) => x.id === 'fxo_99').extraEstado, 'porContabilizar');
  assert.strictEqual(r.excepciones.find((e) => e.comprobante === '99').lado, 'EXTRA_VENTA');
  const tipos = r.excepciones.map((e) => `${e.tipo}|${e.comprobante}`).sort();
  assert.deepStrictEqual(tipos, [
    `${TIPOS.PENDIENTE}|11`, `${TIPOS.FALTAN}|12`, `${TIPOS.DUPLICADO}|13`, `${TIPOS.IMPORTE}|14`, `${TIPOS.IMPORTE}|14`, `${TIPOS.IMPORTE}|14`,
    `${TIPOS.REVISION_CON_MOV}|16`, `${TIPOS.SIN_OPERACION}|20`, `${TIPOS.MANUAL}|20`, `${TIPOS.PEND_SIN_OPERACION}|77`, `${TIPOS.POR_CONTABILIZAR}|99`,
  ].sort());
  const pend = r.excepciones.find((e) => e.tipo === TIPOS.PENDIENTE);
  assert.deepStrictEqual([pend.cuenta, pend.cuit, pend.lado, pend.moneda], ['5000', '20111111112', 'BUY', 'ARS']);
  // Duplicado: el importe es el de la orden (1.600.000 en pesos), no la suma de los dos movimientos.
  assert.strictEqual(r.excepciones.find((e) => e.tipo === TIPOS.DUPLICADO).importe, r.ordenes.find((x) => x.id === 'fxo_13').ars);
  // La cuenta del cliente en pesos sale del 25002 (misma Caja de Ahorro que el 25003).
  assert.strictEqual(r.excepciones.find((e) => e.tipo === TIPOS.FALTAN).cuenta, '5000');
});

test('indicadores y semáforo por lado', () => {
  const r = escenario();
  const datos = { ...r, lados: config.lados };
  const [compra, venta] = config.lados;
  const ic = calculo.indicadores(datos, '2026-11-04', compra);
  // La 99 (sin 25001-25012) va en la sección 25034/25035.
  assert.strictEqual(ic.bs.completadas, 4);
  assert.deepStrictEqual([ic.bs.completas, ic.bs.pendientes, ic.bs.incompletas, ic.bs.porContabilizar, ic.bs.noCompletadasEnIbs, ic.bs.failed, ic.bs.revision], [2, 1, 1, 0, 1, 1, 1]);
  // Solo movimientos de órdenes COMPLETED (la 16 no cuenta). 25003: 10 y 13 -> rojo.
  assert.strictEqual(ic.ibs['25003'].n, 2);
  assert.strictEqual(ic.colores['25003'].n, 'err');
  // 25001: 10, 11, 12, 13 en IBS = 4 esperadas.
  assert.deepStrictEqual([ic.ibs['25001'].n, ic.colores['25001'].n], [4, 'ok']);
  const ie = calculo.indicadoresExtra(datos, '2026-11-04', config.extras.find((e) => e.side === 'BUY'), config.movsExtra);
  assert.deepStrictEqual([ie.bs.completadas, ie.bs.porContabilizar, calculo.semaforoExtra(ie).color], [1, 1, 'amarillo']);
  assert.strictEqual(calculo.semaforo(ic, compra).color, 'rojo');
  const iv = calculo.indicadores(datos, '2026-11-04', venta);
  assert.strictEqual(iv.colores['25008'].importe, 'err');
  assert.strictEqual(iv.colores['25010'].importe, 'ok');
  // Un día sin nada: verde.
  const vacio = calculo.indicadores({ ordenes: [], movimientos: [], pendientes: [], excepciones: [] }, '2026-11-05', compra);
  assert.strictEqual(calculo.semaforo(vacio, compra).color, 'verde');
});

test('reporte PDF del día', () => {
  const r = escenario();
  const datos = { ...r, lados: config.lados, extrasDef: config.extras, movsExtraDef: config.movsExtra, rango: { desde: '2026-11-04', hasta: '2026-11-05' }, generado: '2026-11-05 09:00:00', avisos: [], ultimaCarga: null };
  const pdf = generarReporte({ datos, dia: '2026-11-04', usuario: 'auditor', ahora: new Date('2026-11-05T12:00:00Z') });
  assert.ok(pdf.buffer.slice(0, 5).toString() === '%PDF-');
  assert.match(pdf.nombre, /^conciliacion-fx-2026-11-04-/);
  assert.match(pdf.sha256, /^[0-9a-f]{64}$/);
});

test('semáforo: toma el color del peor indicador, no el de las excepciones', () => {
  // Orden con débito pendiente (amarillo) + un pendiente sin orden del día anterior (excepción roja, sin indicador).
  const r = conciliar({
    movimientos: movsDe('11', 'BUY', 1600000, 1000, { menos: ['25003'] }),
    pendientes: [{ moncod: '0', cuecod: '5000', comprobante: '11', movcod: '25003', importe: 1600000, fechaOrigen: '2026-11-04', motivo: 'x' },
      { moncod: '0', cuecod: '6000', comprobante: '77', movcod: '25003', importe: 500, fechaOrigen: '2026-11-04', motivo: 'x' }],
    ordenes: [o('11')],
    config,
  });
  const compra = config.lados[0];
  const ind = calculo.indicadores({ ...r, lados: config.lados }, '2026-11-04', compra);
  assert.ok(ind.excepciones.some((e) => e.tipo === TIPOS.PEND_SIN_OPERACION));
  assert.strictEqual(calculo.estados(ind, compra).movs['25003'], 'warn');
  const sem = calculo.semaforo(ind, compra);
  assert.strictEqual(sem.color, 'amarillo');
  assert.ok(sem.motivos.some((m) => /débito pendiente/.test(m)));
});

test('movimientos de IBS sin orden en BankService: diferencia (rojo)', () => {
  const r = conciliar({ movimientos: [...movsDe('10', 'BUY', 1600000, 1000), ...movsDe('20', 'BUY', 100, 1)], pendientes: [], ordenes: [o('10')], config });
  const compra = config.lados[0];
  const ind = calculo.indicadores({ ...r, lados: config.lados }, '2026-11-04', compra);
  assert.deepStrictEqual([ind.sinOrden.comprobantes, ind.sinOrden.n, ind.sinOrden.ARS, ind.sinOrden.USD], [1, 6, 300, 3]);
  assert.strictEqual(calculo.estados(ind, compra).sinOrden, 'err');
  const sem = calculo.semaforo(ind, compra);
  assert.strictEqual(sem.color, 'rojo');
  assert.ok(sem.motivos.some((m) => /no figuran en BankService FX/.test(m)));
  // Con la orden en la base (el servidor la encuentra en MariaDB), deja de ser diferencia.
  const r2 = conciliar({ movimientos: [...movsDe('10', 'BUY', 1600000, 1000), ...movsDe('20', 'BUY', 100, 1)], pendientes: [], ordenes: [o('10'), o('20', { ars: 100, usd: 1, fecha: '2026-10-30' })], config });
  const ind2 = calculo.indicadores({ ...r2, lados: config.lados }, '2026-11-04', compra);
  assert.strictEqual(ind2.sinOrden.comprobantes, 0);
  assert.ok(!r2.excepciones.some((e) => e.tipo === TIPOS.SIN_OPERACION));
});

test('ordenesDesdeFilas: el comprobante va sin ceros a la izquierda', () => {
  assert.strictEqual(bs.ordenesDesdeFilas([{ id: 'x', comprobante: '005204', status: 'COMPLETED', side: 'BUY', ars: '1.00', usd: '0.01', fecha_operacion: '2026-11-04' }])[0].comprobante, '5204');
});

test('movimiento manual: solo si el comprobante no está en BankService', () => {
  const r = conciliar({
    movimientos: [...movsDe('10', 'BUY', 1600000, 1000, { usuario: '29318967' }), ...movsDe('20', 'BUY', 100, 1, { usuario: '29318967' })],
    pendientes: [], ordenes: [o('10')], config,
  });
  assert.deepStrictEqual(r.excepciones.filter((e) => e.tipo === TIPOS.MANUAL).map((e) => e.comprobante), ['20']);
  const ind = calculo.indicadores({ ...r, lados: config.lados }, '2026-11-04', config.lados[0]);
  assert.strictEqual(ind.manuales, 6);
});

test('órdenes con débito pendiente: cantidad por moneda', () => {
  const pend = (comp, cod, importe) => ({ moncod: cod === '25005' ? '2' : '0', cuecod: '5000', comprobante: comp, movcod: cod, importe, fechaOrigen: '2026-11-04', motivo: 'x' });
  const r = conciliar({
    movimientos: [...movsDe('11', 'BUY', 1600000, 1000, { menos: ['25003'] }), ...movsDe('12', 'BUY', 1600000, 1000, { menos: ['25005'] }), ...movsDe('13', 'BUY', 1600000, 1000, { menos: ['25003'] })],
    pendientes: [pend('11', '25003', 1600000), pend('12', '25005', 1000), pend('13', '25003', 1600000)],
    ordenes: [o('11'), o('12'), o('13')],
    config,
  });
  const ind = calculo.indicadores({ ...r, lados: config.lados }, '2026-11-04', config.lados[0]);
  assert.deepStrictEqual([ind.bs.pendientes, ind.bs.pendArsN, ind.bs.pendUsdN, ind.bs.pendArs, ind.bs.pendUsd], [3, 2, 1, 3200000, 1000]);
});

test('faltan movimientos: una excepción por movimiento, con moneda, importe y cuenta', () => {
  const r = conciliar({ movimientos: movsDe('12', 'BUY', 1600000, 1000, { menos: ['25003', '25006'] }), pendientes: [], ordenes: [o('12', { nombre: 'PEREZ JUAN' })], config });
  const faltan = r.excepciones.filter((e) => e.tipo === TIPOS.FALTAN);
  assert.deepStrictEqual(faltan.map((e) => [e.movcod, e.titular, e.moneda, e.importe, e.cuenta, e.cuit]), [['25003', 'PEREZ JUAN', 'ARS', 1600000, '5000', '20111111112'], ['25006', 'Cocos Capital S.A.', 'USD', 1000, '11000525', '30708424478']]);
  assert.match(faltan[0].detalle, /^Falta el 25003 \(Caja de Ahorro del cliente · pesos\) por \$ 16\.000,00\. IBS tiene 25001, 25002, 25004, 25005\./);
});

test('faltan movimientos: no incluye ni menciona los que están en débitos pendientes', () => {
  const r = conciliar({
    movimientos: movsDe('12', 'BUY', 1600000, 1000, { menos: ['25003', '25006'] }),
    pendientes: [{ moncod: '0', cuecod: '5000', comprobante: '12', movcod: '25003', importe: 1600000, fechaOrigen: '2026-11-04', motivo: 'x' }],
    ordenes: [o('12')],
    config,
  });
  const faltan = r.excepciones.filter((e) => e.tipo === TIPOS.FALTAN);
  assert.deepStrictEqual(faltan.map((e) => e.detalle), ['Falta el 25006 (Cuenta Corriente 11000525 · USD) por US$ 10,00. IBS tiene 25001, 25002, 25004, 25005.']);
  assert.ok(r.excepciones.some((e) => e.tipo === TIPOS.PENDIENTE));
});

test('órdenes ABANDONED: no se tienen en cuenta (salvo que IBS tenga movimientos)', () => {
  const r = conciliar({ movimientos: movsDe('10', 'BUY', 1600000, 1000), pendientes: [], ordenes: [o('10'), o('', { id: 'fxo_ab', status: 'ABANDONED' }), o('31', { status: 'ABANDONED' })], config });
  assert.deepStrictEqual(r.excepciones, []);
  const ind = calculo.indicadores({ ...r, lados: config.lados }, '2026-11-04', config.lados[0]);
  assert.deepStrictEqual([ind.bs.completadas, ind.bs.revision, ind.bs.failed], [1, 0, 0]);
  assert.strictEqual(calculo.semaforo(ind, config.lados[0]).color, 'verde');
  // Con movimientos en IBS de su comprobante sí se informa.
  const r2 = conciliar({ movimientos: movsDe('31', 'BUY', 1600000, 1000), pendientes: [], ordenes: [o('31', { status: 'ABANDONED' })], config });
  assert.deepStrictEqual(r2.excepciones.map((e) => e.tipo), [TIPOS.REVISION_CON_MOV]);
  assert.match(r2.excepciones[0].detalle, /ABANDONED/);
});

test('cuentas fijas: 25001/25012 en 11000524 y 25006/25007 en 11000525', () => {
  // Faltan el 25001 y el 25004: el 25001 va con su cuenta fija; el 25004 toma la Caja de Ahorro en USD del
  // 25005 (no la Cuenta Corriente del 25006).
  const r = conciliar({ movimientos: movsDe('12', 'BUY', 1600000, 1000, { menos: ['25001', '25004'] }), pendientes: [], ordenes: [o('12')], config });
  assert.deepStrictEqual(r.excepciones.filter((e) => e.tipo === TIPOS.FALTAN).map((e) => [e.movcod, e.cuenta, e.titular]), [['25001', '11000524', 'Cocos Capital S.A.'], ['25004', '5002', 'Cliente']]);
  // Un 25006 en otra cuenta es "Cuenta distinta".
  const movs = movsDe('13', 'SELL', 1600000, 1000).map((m) => (m.movcod === '25007' ? { ...m, cuecod: '7777' } : m));
  const r2 = conciliar({ movimientos: movs, pendientes: [], ordenes: [o('13', { side: 'SELL' })], config });
  assert.deepStrictEqual(r2.excepciones.map((e) => [e.tipo, e.movcod, e.cuenta]), [[TIPOS.CUENTA, '25007', '7777']]);
  assert.match(r2.excepciones[0].detalle, /tiene que ir en la 11000525/);
});

test('completarCuentas: busca por CUIT la cuenta en la moneda (una sola consulta)', async () => {
  const { completarCuentas, consultaCuentasPorCuit } = require('../../lib/fx/servicio');
  assert.match(consultaCuentasPorCuit(['20999999990']), /convert\(varchar\(20\), c\.nrodoc\) in \('20999999990'\)/);
  const r = conciliar({ movimientos: movsDe('13', 'BUY', 1600000, 1000, { menos: ['25004', '25005', '25006'] }), pendientes: [], ordenes: [o('13', { cuit: '20999999990' })], config });
  const consultas = [];
  await completarCuentas(async (q) => { consultas.push(q); return [{ cuecod: 11111, moncod: 0, nrodoc: '20999999990' }, { cuecod: 99001, moncod: 2, nrodoc: 20999999990 }]; }, r.excepciones, []);
  assert.strictEqual(consultas.length, 1);
  // Los del cliente (25004, 25005) toman su Caja de Ahorro en USD buscada por CUIT; el 25006 su cuenta fija.
  assert.deepStrictEqual(r.excepciones.filter((e) => e.tipo === TIPOS.FALTAN).map((e) => e.cuenta), ['99001', '99001', '11000525']);
});

test('nombre del cliente: se lee del archivo y una recarga lo completa en las órdenes ya cargadas', () => {
  const r = bs.leerArchivo('fx.csv', [COLS.join(','), filaCsv(orden('fxo_200'))].join('\n'));
  assert.strictEqual(r.filas[0].nombre, 'PEREZ, JUAN');
  const f = r.filas[0];
  const existente = { comprobante: f.comprobante, status: f.status, side: f.side, ars: (f.ars / 100).toFixed(2), usd: (f.usd / 100).toFixed(2), fecha_operacion: f.fechaOperacion, customer_cuit: f.cuit, customer_nombre: '', fail_reason: '' };
  assert.strictEqual(bs.decidir(f, existente), 'actualizar');
  assert.strictEqual(bs.decidir(f, { ...existente, customer_nombre: 'PEREZ, JUAN' }), 'sin-cambios');
  assert.strictEqual(bs.ordenesDesdeFilas([{ ...existente, id: 'x', customer_nombre: 'PEREZ, JUAN' }])[0].nombre, 'PEREZ, JUAN');
});

test('COMPLETED sin registro en IBS: un renglón por cada pata', () => {
  // La 5 (BUY del cliente) no tiene ningún movimiento: va en IBS - FX Venta (25034 - 25035), una fila por pata.
  const r = conciliar({ movimientos: [...movsDe('10', 'BUY', 1600000, 1000), ...movsDe('20', 'BUY', 100, 1)], pendientes: [], ordenes: [o('10'), o('5', { nombre: 'PEREZ JUAN' })], config });
  const f = r.excepciones.filter((e) => e.tipo === TIPOS.SIN_REGISTRO);
  assert.deepStrictEqual(f.map((e) => [e.comprobante, e.lado, e.movcod, e.titular, e.moneda, e.importe]), [
    ['5', 'EXTRA_VENTA', '25034', 'PEREZ JUAN', 'ARS', 1600000], ['5', 'EXTRA_VENTA', '25035', 'PEREZ JUAN', 'USD', 1000],
  ]);
  assert.match(f[0].detalle, /^Falta el 25034 \(Débito pesos\) por \$ 16\.000,00\. IBS no tiene ningún movimiento/);
  const ie = calculo.indicadoresExtra(r, '2026-11-04', config.extras.find((e) => e.side === 'BUY'), config.movsExtra);
  assert.strictEqual(ie.bs.sinRegistro, 1);
  // Con un movimiento de la otra operación se queda en compra: las 6 patas.
  const r2 = conciliar({ movimientos: [...movsDe('10', 'BUY', 1600000, 1000), ...movsDe('5', 'SELL', 1600000, 1000).slice(0, 1)], pendientes: [], ordenes: [o('10'), o('5', { nombre: 'PEREZ JUAN' })], config });
  const f2 = r2.excepciones.filter((e) => e.tipo === TIPOS.SIN_REGISTRO);
  assert.deepStrictEqual(f2.map((e) => [e.comprobante, e.movcod, e.titular, e.moneda, e.importe, e.cuenta]), [
    ['5', '25001', 'Cocos Capital S.A.', 'ARS', 1600000, '11000524'], ['5', '25002', 'PEREZ JUAN', 'ARS', 1600000, ''], ['5', '25003', 'PEREZ JUAN', 'ARS', 1600000, ''],
    ['5', '25004', 'PEREZ JUAN', 'USD', 1000, ''], ['5', '25005', 'PEREZ JUAN', 'USD', 1000, ''], ['5', '25006', 'Cocos Capital S.A.', 'USD', 1000, '11000525'],
  ]);
  assert.strictEqual(calculo.indicadores({ ...r2, lados: config.lados }, '2026-11-04', config.lados[0]).bs.sinRegistro, 1);
});

// 25034 (débito) / 25035 (crédito): cambio de moneda en las Cajas de Ahorro del cliente.
const extra = (comp, cod, moncod, importe, x = {}) => ({ usuario: '123123123', sistcod: '5', moncod, cuecod: moncod === '2' ? '5002' : '5000', fecha: '2026-11-04', comprobante: comp, movcod: cod, signo: 1, importe, ...x });

test('25034/25035: las órdenes sin 25001-25012 van a la sección de su side', () => {
  const r = conciliar({
    movimientos: [
      ...movsDe('10', 'BUY', 1600000, 1000), // BUY con sus 6 movimientos: queda en IBS - FX Venta de USD (25001 - 25006)
      ...movsDe('11', 'BUY', 1600000, 1000), extra('11', '25035', '2', 1000), // compra con 25001-25006 y además un 25035
      extra('40', '25034', '0', 1600000), extra('40', '25035', '2', 1000), // OK: por comprobante
      extra('941', '25034', '0', 1600000), extra('941', '25035', '2', 1000), // OK: por ticket
      extra('42', '25034', '0', 1600000), // falta el crédito
      extra('43', '25034', '0', 1600000), extra('43', '25035', '0', 1600000), // crédito en pesos (la compra acredita USD)
      extra('44', '25034', '0', 1500000), extra('44', '25035', '2', 1000), // importe distinto a la orden
      extra('45', '25034', '0', 1600000, { sistcod: '3' }), extra('45', '25035', '2', 1000), // fuera de la Caja de Ahorro
      extra('99', '25034', '0', 100), // sin orden en BankService: débito en pesos -> compra
      extra('50', '25034', '2', 1000), extra('50', '25035', '0', 1600000), // venta OK: débito USD, crédito pesos
      extra('52', '25035', '0', 1600000), // venta con el débito en pendientes
    ],
    pendientes: [{ moncod: '2', cuecod: '5002', comprobante: '52', movcod: '25034', importe: 1000, fechaOrigen: '2026-11-03', motivo: 'Sin saldo' }],
    ordenes: [o('10'), o('11'),
      ...[o('40'), o('41', { ticket: '941' }), o('42'), o('43'), o('44'), o('45'), o('50', { side: 'SELL' }), o('51', { side: 'SELL' }), o('52', { side: 'SELL' })].map((x) => ({ ...x, fecha: '2026-11-03' }))],
    config,
  });
  const clase = Object.fromEntries(r.ordenes.map((x) => [x.comprobante, x.clase]));
  assert.deepStrictEqual([clase['10'], clase['11'], clase['40'], clase['50']], ['completa', 'completa', 'extra', 'extra']);
  const exc = (lado) => r.excepciones.filter((e) => e.lado === lado).map((e) => `${e.comprobante}|${e.movcod}|${e.tipo}`).sort();
  assert.deepStrictEqual(exc('EXTRA_VENTA'), [
    `11||${TIPOS.EXTRA_DOBLE}`, `42|25035|${TIPOS.EXTRA_FALTA}`, `43|25035|${TIPOS.EXTRA_MONEDA}`, `44|25034|${TIPOS.EXTRA_IMPORTE}`, `45|25034|${TIPOS.EXTRA_CUENTA}`, `99||${TIPOS.EXTRA_SIN_OPERACION}`,
  ].sort());
  assert.deepStrictEqual(exc('EXTRA_COMPRA'), [`51|25034|${TIPOS.SIN_REGISTRO}`, `51|25035|${TIPOS.SIN_REGISTRO}`, `52|25034|${TIPOS.PENDIENTE}`].sort());
  const sr = r.excepciones.filter((e) => e.comprobante === '51');
  assert.deepStrictEqual(sr.map((e) => [e.moneda, e.importe]), [['USD', 1000], ['ARS', 1600000]]);
  // No ensucian la compra y la venta.
  assert.ok(!r.excepciones.some((e) => ['BUY', 'SELL'].includes(e.lado)));
  const indBuy = calculo.indicadores({ ...r, lados: config.lados }, null, config.lados[0]);
  assert.strictEqual(indBuy.bs.completadas, 2);
  const defBuy = config.extras.find((e) => e.side === 'BUY');
  const defSell = config.extras.find((e) => e.side === 'SELL');
  const ib = calculo.indicadoresExtra(r, null, defBuy, config.movsExtra);
  assert.deepStrictEqual([ib.bs.completadas, ib.bs.ok, ib.bs.diferencias, ib.bs.ars, ib.bs.usd], [6, 2, 4, 6 * 1600000, 6 * 1000]);
  assert.deepStrictEqual([ib.sinOperacion, ib.otras, ib.porTicket], [1, 1, 1]);
  assert.deepStrictEqual([ib.por['25034|ARS'].n, ib.por['25034|USD'].n, ib.por['25035|ARS'].n, ib.por['25035|USD'].n], [6, 0, 0, 4]); // sin el 99 (sin operación) ni el 25035 de la 11 (otros)
  // El 25035 en pesos de la 43 (BUY) es de compra por su moneda: sale en la compra, no en la venta.
  assert.strictEqual(r.extras.find((x) => x.comprobante === '43' && x.movcod === '25035').lado, 'EXTRA_COMPRA');
  assert.strictEqual(calculo.semaforoExtra(ib).color, 'rojo');
  const is = calculo.indicadoresExtra(r, '2026-11-03', defSell, config.movsExtra);
  assert.deepStrictEqual([is.bs.completadas, is.bs.ok, is.bs.sinRegistro, is.bs.pendientes], [3, 1, 1, 1]);
  assert.deepStrictEqual([is.colores.deb, is.colores.cre], ['err', 'err']); // hay una sin registro
  assert.strictEqual(calculo.semaforoExtra(is).color, 'rojo');
  assert.strictEqual(r.extras.find((x) => x.comprobante === '941').encontradoPor, 'ticket');
});

test('25034/25035 sin orden en BankService: débito en USD y crédito en pesos van a la compra del banco', () => {
  const r = conciliar({ movimientos: [extra('777', '25034', '2', 1000), extra('777', '25035', '0', 1600000), extra('778', '25034', '0', 1600000), extra('778', '25035', '2', 1000)], pendientes: [], ordenes: [], config });
  assert.deepStrictEqual(r.extras.map((x) => [x.comprobante, x.movcod, x.lado]), [['777', '25034', 'EXTRA_COMPRA'], ['777', '25035', 'EXTRA_COMPRA'], ['778', '25034', 'EXTRA_VENTA'], ['778', '25035', 'EXTRA_VENTA']]);
  const compra = calculo.indicadoresExtra(r, '2026-11-04', config.extras.find((e) => e.titulo.includes('Compra')), config.movsExtra);
  assert.deepStrictEqual([compra.sinOperacion, compra.por['25034|USD'].n, compra.por['25035|ARS'].n], [1, 0, 0]); // sin orden: solo en "sin operación"
  assert.strictEqual(config.lados.find((l) => l.lado === 'SELL').titulo, 'IBS - FX Compra de USD (25007 - 25012)');
});

test('25034/25035: un ticket que coincide con el comprobante de otra orden no se cruza con la equivocada', () => {
  const r = conciliar({
    movimientos: [
      ...movsDe('300', 'BUY', 1600000, 1000), // BUY 300 con sus 25001-25006
      extra('300', '25034', '2', 1000), extra('300', '25035', '0', 1600000), // 25034/25035 del ticket 300 (SELL 60)
      ...movsDe('301', 'BUY', 1600000, 1000), extra('301', '25035', '0', 5), // compra del banco: sin otra orden, va a Compra
    ],
    pendientes: [],
    ordenes: [o('300'), o('301'), o('60', { side: 'SELL', ticket: '300' })],
    config,
  });
  assert.deepStrictEqual(r.extras.map((x) => [x.comprobante, x.ordenId, x.encontradoPor, x.lado]), [
    ['300', 'fxo_60', 'ticket', 'EXTRA_COMPRA'], ['300', 'fxo_60', 'ticket', 'EXTRA_COMPRA'], ['301', 'fxo_301', 'comprobante', 'EXTRA_COMPRA'],
  ]);
  assert.strictEqual(r.ordenes.find((x) => x.id === 'fxo_60').extraEstado, 'ok');
  // La 301 ya tiene sus 25001-25006: el 25035 en pesos va a "Otros" de la compra (por la moneda), no de la venta.
  assert.deepStrictEqual(r.excepciones.filter((e) => e.tipo === TIPOS.EXTRA_DOBLE).map((e) => [e.comprobante, e.lado]), [['301', 'EXTRA_COMPRA']]);
  const venta = calculo.indicadoresExtra(r, null, config.extras.find((e) => e.side === 'BUY'), config.movsExtra);
  assert.strictEqual(venta.otras, 0);
});

test('25034/25035: el indicador va en rojo si no coinciden los comprobantes aunque cuadren los totales', () => {
  // La orden 400 (SELL) no tiene su 25034 en USD, pero hay otro 25034 USD por el mismo importe sin orden.
  const r = conciliar({
    movimientos: [...movsDe('10', 'BUY', 1600000, 1000), extra('400', '25035', '0', 1600000), extra('999', '25034', '2', 1000)],
    pendientes: [],
    ordenes: [o('10'), o('400', { side: 'SELL' })],
    config,
  });
  const compra = calculo.indicadoresExtra(r, null, config.extras.find((e) => e.side === 'SELL'), config.movsExtra);
  // El 999 no cruza con ninguna orden: no suma en 25034 Débito · USD, va en "sin operación".
  assert.deepStrictEqual([compra.por['25034|USD'].n, compra.esperado['25034'].n, compra.sinOperacion], [0, 1, 1]);
  assert.strictEqual(compra.colores.deb, 'err');
  assert.strictEqual(compra.colores.cre, 'ok');
  assert.deepStrictEqual([compra.estadoPata['25034'].err, compra.bs.diferencias], [1, 1]);
});

test('25034/25035: cada movimiento sale en la compra o venta que indica su moneda', () => {
  // Débito en pesos y crédito en dólares: venta del banco, aunque coincida con una orden SELL.
  const r = conciliar({
    movimientos: [extra('6100', '25034', '0', 1600000), extra('6100', '25035', '2', 1000), extra('6200', '25034', '0', 1600000), extra('6202', '25035', '2', 1000)],
    pendientes: [], ordenes: [o('6100', { side: 'SELL' })], config,
  });
  assert.deepStrictEqual(r.extras.map((x) => x.lado), ['EXTRA_VENTA', 'EXTRA_VENTA', 'EXTRA_VENTA', 'EXTRA_VENTA']);
});

test('leerArchivo: formato nuevo de BankService FX (columnas agregadas, se leen por nombre)', () => {
  const enc = 'id,status,side,fundedBy,transferRequested,pair,currency,amount,counterCurrency,counterAmount,price,basePrice,spreadPercentage,spreadAmount,effectivePrice,bcraTransactionId,bcraApprovedAt,receiptNumber,ticketNumber,hasTicketPdf,failReason,failureCategory,createdAt,confirmedAt,expiresAt,settlementTimestamp,settlementDate,customerId,customerCUIT,customerFullName,customerTenantExternalId,customerExternalId';
  const fila = 'fxo_prueba1,COMPLETED,BUY,TENANT,false,USD/ARS,ARS,160000,USD,100,1600,1590,0.7,1000,1600.01,BCRA123,2026-12-09T03:00:01.029Z,12345,,false,,,2026-12-09T02:59:50.798Z,2026-12-09T03:00:00.255Z,2026-12-09T03:04:50.797Z,2026-12-09T03:00:00.255Z,2026-12-09,cus_x,20999999990,CLIENTE DE PRUEBA,tenant-x,';
  const r = bs.leerArchivo('fx.csv', `${enc}\n${fila}\n`);
  assert.deepStrictEqual(r.rechazadas, []);
  const [o] = r.filas;
  assert.deepStrictEqual([o.id, o.comprobante, o.status, o.side, o.ars, o.usd, o.fechaOperacion, o.cuit, o.nombre, o.creada, o.fondeo],
    ['fxo_prueba1', '12345', 'COMPLETED', 'BUY', 16000000, 10000, '2026-12-09', '20999999990', 'CLIENTE DE PRUEBA', '2026-12-08 23:59:50', 'TENANT']);
});

test('fundedBy: TENANT se concilia contra 25001-25012 y BANK contra 25034/25035', () => {
  const r = conciliar({
    movimientos: [
      ...movsDe('10', 'BUY', 1600000, 1000), // para el corte de IBS
      extra('61', '25034', '0', 1600000), extra('61', '25035', '2', 1000), // BANK con sus 25034/25035: OK
      ...movsDe('62', 'BUY', 1600000, 1000), // BANK con movimientos 25001-25006
      extra('63', '25034', '0', 1600000), extra('63', '25035', '2', 1000), // TENANT con 25034/25035
    ],
    pendientes: [],
    ordenes: [o('10', { fundedBy: 'TENANT' }), o('60', { fundedBy: 'TENANT' }), o('61', { fundedBy: 'BANK' }), o('62', { fundedBy: 'BANK' }), o('63', { fundedBy: 'TENANT' })]
      .map((x) => ({ ...x, fecha: x.comprobante === '10' ? '2026-11-04' : '2026-11-03' })),
    config,
  });
  const clase = Object.fromEntries(r.ordenes.map((x) => [x.comprobante, [x.clase, x.extraEstado || '']]));
  // TENANT sin movimientos: queda en compra/venta (sin registro), ya no pasa a 25034/25035.
  assert.deepStrictEqual(clase['60'], ['sinRegistro', '']);
  assert.deepStrictEqual(clase['61'], ['extra', 'ok']);
  assert.deepStrictEqual(clase['62'], ['extra', 'sinRegistro']);
  assert.deepStrictEqual(clase['63'][0], 'sinRegistro');
  const tipos = (comp) => r.excepciones.filter((e) => e.comprobante === comp).map((e) => e.tipo);
  assert.ok(tipos('62').includes(TIPOS.FONDEO_BANK_CON_MOV));
  assert.ok(tipos('63').includes(TIPOS.EXTRA_DOBLE));
  assert.match(r.excepciones.find((e) => e.tipo === TIPOS.EXTRA_DOBLE).detalle, /fundedBy TENANT/);
  // Los 25001-25006 de la 62 (BANK) no suman en compra: se cuentan aparte y ponen el semáforo en rojo.
  const ic = calculo.indicadores({ ...r, lados: config.lados }, null, config.lados[0]);
  assert.deepStrictEqual([ic.ibs['25001'].n, ic.deBank.comprobantes, calculo.estados(ic, config.lados[0]).deBank], [1, 1, 'err']);
});

test('25034/25035: la orden se busca el día del movimiento, días posteriores o un día antes', () => {
  const r = conciliar({
    movimientos: [
      ...movsDe('10', 'BUY', 1600000, 1000),
      extra('70', '25034', '0', 1600000), extra('70', '25035', '2', 1000), // orden del día anterior: cruza
      extra('71', '25034', '0', 1600000), extra('71', '25035', '2', 1000), // orden de dos días después: cruza
      extra('72', '25034', '0', 1600000), extra('72', '25035', '2', 1000), // orden de dos días antes: no cruza
    ],
    pendientes: [],
    ordenes: [o('10'), o('70', { fundedBy: 'BANK', fecha: '2026-11-03' }), o('71', { fundedBy: 'BANK', fecha: '2026-11-06' }), o('72', { fundedBy: 'BANK', fecha: '2026-11-02' })],
    config,
  });
  const est = Object.fromEntries(r.ordenes.map((x) => [x.comprobante, x.extraEstado || '']));
  assert.deepStrictEqual([est['70'], est['71']], ['ok', 'ok']);
  assert.notStrictEqual(est['72'], 'ok');
  const sinOp = r.excepciones.find((e) => e.comprobante === '72' && e.tipo === TIPOS.EXTRA_SIN_OPERACION);
  assert.match(sinOp.detalle, /orden fxo_72 de BankService del 02\/11\/2026, que es anterior al día hábil anterior al movimiento/);
});

test('25034/25035: con el número en dos órdenes (receipt y ticket) se elige la del mismo importe', () => {
  const r = conciliar({
    movimientos: [...movsDe('10', 'BUY', 1600000, 1000), extra('80', '25034', '0', 800000), extra('80', '25035', '2', 500)],
    pendientes: [],
    // La 80 por receiptNumber es de otro importe; la 81 tiene ticket 80 y el importe de los movimientos.
    ordenes: [o('10'), o('80', { fundedBy: 'BANK' }), o('81', { fundedBy: 'BANK', ticket: '80', ars: 800000, usd: 500 })],
    config,
  });
  assert.deepStrictEqual(r.extras.map((x) => [x.ordenId, x.encontradoPor]), [['fxo_81', 'ticket'], ['fxo_81', 'ticket']]);
  assert.strictEqual(r.ordenes.find((x) => x.id === 'fxo_81').extraEstado, 'ok');
});

test('25034/25035: la ventana es de un día hábil hacia atrás (sin fines de semana ni feriados)', () => {
  const lunes = (x) => ({ ...x, fecha: '2026-11-09' });
  const r = conciliar({
    movimientos: [
      ...movsDe('10', 'BUY', 1600000, 1000, { fecha: '2026-11-09' }),
      lunes(extra('85', '25034', '0', 1600000)), lunes(extra('85', '25035', '2', 1000)), // orden del viernes: cruza
      lunes(extra('86', '25034', '0', 1600000)), lunes(extra('86', '25035', '2', 1000)), // orden del jueves: no cruza
    ],
    pendientes: [],
    ordenes: [o('10', { fecha: '2026-11-09' }), o('85', { fundedBy: 'BANK', fecha: '2026-11-06' }), o('86', { fundedBy: 'BANK', fecha: '2026-11-05' })],
    config,
  });
  const est = Object.fromEntries(r.ordenes.map((x) => [x.comprobante, x.extraEstado || '']));
  assert.strictEqual(est['85'], 'ok');
  assert.notStrictEqual(est['86'], 'ok');
  // Con el viernes feriado, el hábil anterior al lunes es el jueves: la 86 cruza.
  const r2 = conciliar({
    movimientos: [...movsDe('10', 'BUY', 1600000, 1000, { fecha: '2026-11-09' }), lunes(extra('86', '25034', '0', 1600000)), lunes(extra('86', '25035', '2', 1000))],
    pendientes: [],
    ordenes: [o('10', { fecha: '2026-11-09' }), o('86', { fundedBy: 'BANK', fecha: '2026-11-05' })],
    config,
    feriados: new Set(['2026-11-06']),
  });
  assert.strictEqual(r2.ordenes.find((x) => x.comprobante === '86').extraEstado, 'ok');
});

test('excepciones FX: contraparte de 25001 a 25006 (cliente o Cocos)', () => {
  const r = conciliar({ movimientos: [...movsDe('10', 'BUY', 1600000, 1000), ...movsDe('20', 'BUY', 1600000, 1000, { menos: ['25001', '25002', '25005', '25006'] })], pendientes: [],
    ordenes: [o('10'), o('20', { nombre: 'CLIENTE PRUEBA', cuit: '20999999990' })], config });
  const cp = Object.fromEntries(r.excepciones.filter((e) => e.comprobante === '20').map((e) => [e.movcod, [e.contraparteNombre, e.contraparteCuit]]));
  assert.deepStrictEqual(cp, {
    25001: ['CLIENTE PRUEBA', '20999999990'], 25002: ['COCOS CAPITAL S.A', '30708424478'],
    25005: ['COCOS CAPITAL S.A', '30708424478'], 25006: ['CLIENTE PRUEBA', '20999999990'],
  });
});
