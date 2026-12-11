'use strict';
const test = require('node:test');
const assert = require('node:assert');
const config = require('../../lib/transfCaCc/config');
const bs = require('../../lib/transfCaCc/bankservice');

const H = bs.ENCABEZADO.join(',');
const fila = (comp, estado, { creada = '2026-11-16 10:00:00', ejecutada = '2026-11-16 10:00:05', monto = '1000', moneda = 'ARS', cbu = '3120001902000000050011' } = {}) =>
  [comp, creada, estado === 'APPROVED' ? ejecutada : '—', estado, '"PEREZ, JUAN"', '20111111112', cbu, '3120001901000110004922', 'COCOS', '30708424478', monto, moneda, '—', '—'].join(',');
const csv = (...filas) => '﻿' + [H, ...filas].join('\n') + '\n';

// Conexión falsa en memoria: interpreta solo las consultas de cargarArchivo.
function conexionFalsa() {
  const db = { cargas: [], movs: new Map(), auditoria: [] };
  let snapshot = null;
  const conn = {
    db,
    async beginTransaction() { snapshot = JSON.stringify({ cargas: db.cargas, movs: [...db.movs], auditoria: db.auditoria }); },
    async commit() { snapshot = null; },
    async rollback() { const s = JSON.parse(snapshot); db.cargas = s.cargas; db.movs = new Map(s.movs); db.auditoria = s.auditoria; },
    async query(sql, p) {
      if (/^SELECT id, nombre, cargado_en FROM bankservice_cargas/.test(sql)) return [db.cargas.filter((c) => c.hash === p[0])];
      if (/^INSERT INTO bankservice_cargas/.test(sql)) { db.cargas.push({ id: db.cargas.length + 1, nombre: p[0], hash: p[1], cargado_en: p[8] }); return [{ insertId: db.cargas.length }]; }
      if (/^\s*SELECT comprobante, moncod/.test(sql)) return [p.filter((c) => db.movs.has(c)).map((c) => db.movs.get(c))];
      if (/^\s*UPDATE bankservice_movimientos SET cuit_titular = IF/.test(sql)) {
        const n = p.length / 9;
        const cols = ['cuit_titular', 'titular', 'destinatario', 'cuit_destinatario'];
        let afectadas = 0;
        for (let i = 0; i < n; i++) {
          const m = db.movs.get(p[i * 2]);
          if (!m || cols.every((c) => m[c])) continue;
          cols.forEach((c, k) => { if (!m[c]) m[c] = p[k * n * 2 + i * 2 + 1]; });
          afectadas++;
        }
        return [{ affectedRows: afectadas }];
      }
      if (/^\s*INSERT INTO bankservice_movimientos/.test(sql)) {
        if (conn.fallarEn === p[0]) throw new Error('falla simulada');
        db.movs.set(p[0], { comprobante: p[0], moncod: p[1], cuecod: p[2], cuit_titular: p[3], monto: p[4], estado: p[5], creada: p[6], ejecutada: p[7], fecha_operacion: p[8], error: p[9], titular: p[10], destinatario: p[11], cuit_destinatario: p[12], sentido: p[13], cuecod_destino: p[14] });
        return [{}];
      }
      if (/^\s*UPDATE bankservice_movimientos/.test(sql)) { db.movs.set(p[16], { comprobante: p[16], moncod: p[0], cuecod: p[1], cuit_titular: p[2], monto: p[3], estado: p[4], creada: p[5], ejecutada: p[6], fecha_operacion: p[7], error: p[8], titular: p[9], destinatario: p[10], cuit_destinatario: p[11], sentido: p[12], cuecod_destino: p[13] }); return [{}]; }
      if (/^INSERT INTO bankservice_auditoria/.test(sql)) { db.auditoria.push(/NULL/.test(sql) ? [p[0], null, p[1]] : p.slice(0, 3)); return [{}]; }
      if (/^UPDATE bankservice_cargas/.test(sql)) return [{}];
      throw new Error('consulta no prevista: ' + sql);
    },
  };
  return conn;
}
const cargar = (conn, nombre, contenido) => bs.cargarArchivo(conn, { nombre, contenido }, 'u', '2026-11-18 10:00:00', config);

test('leerArchivo: comillas con comas, "—" vacío, BOM, LF, cuenta y fecha de la operación', () => {
  const r = bs.leerArchivo('a.csv', csv(fila(1, 'APPROVED'), fila(2, 'FAILED', { creada: '2026-11-15 09:00:00' })), config);
  assert.strictEqual(r.rechazadas.length, 0);
  assert.deepStrictEqual(r.filas.map((f) => [f.comprobante, f.cuecod, f.monto, f.fechaOperacion, f.ejecutada]), [['1', '5001', 100000, '2026-11-16', '2026-11-16 10:00:05'], ['2', '5001', 100000, '2026-11-15', null]]);
  assert.deepStrictEqual([r.filas[0].titular, r.filas[0].cuit, r.filas[0].destinatario, r.filas[0].cuitDestinatario], ['PEREZ, JUAN', '20111111112', 'COCOS', '30708424478']);
  assert.ok(!('cbu' in r.filas[0]) && !Object.values(r.filas[0]).includes('3120001902000000050011')); // el CBU no se guarda
});

test('leerArchivo: rechaza fila por fila con motivo y valida el CBU según la moneda', () => {
  const r = bs.leerArchivo('a.csv', csv(fila(1, 'APPROVED'), fila(2, 'RARO'), fila(3, 'APPROVED', { moneda: 'USD' }), fila(4, 'APPROVED', { monto: 'x' }), '5,2026-11-16'), config);
  assert.strictEqual(r.filas.length, 1);
  assert.deepStrictEqual(r.rechazadas.map((x) => x.fila), [3, 4, 5, 6]);
  assert.match(r.rechazadas[1].motivo, /dígitos 9 y 10/);
});

// Transferencia CC -> CA: CBU origen de una Cuenta Corriente (01) y destino en la Caja de
// Ahorro del cliente (02). Cuentas ficticias.
const filaCcCa = (comp, destino = '3120001902000000050011') =>
  [comp, '2026-11-16 10:00:00', '2026-11-16 10:00:05', 'APPROVED', 'COCOS', '30708424478', '3120001901000110005659', destino, '"PEREZ, JUAN"', '20111111112', '1000', 'ARS', '—', '—'].join(',');

test('leerArchivo: transferencia CC -> CA (origen Cuenta Corriente, destino Caja de Ahorro)', () => {
  const r = bs.leerArchivo('a.csv', csv(filaCcCa(1), filaCcCa(2, '3120001901000110004922')), config);
  assert.deepStrictEqual(r.filas.map((f) => [f.comprobante, f.sentido, f.cuecod, f.cuecodDestino]), [['1', 'CC_CA', '11000565', '5001']]);
  assert.match(r.rechazadas[0].motivo, /CBU destino no es una Caja de Ahorro/);
  assert.strictEqual(bs.leerArchivo('a.csv', csv(fila(3, 'APPROVED')), config).filas[0].sentido, 'CA_CC');
});

test('archivo ya cargado: agrega las operaciones que no estaban en la base (antes rechazadas)', async () => {
  const conn = conexionFalsa();
  const contenido = csv(fila(1, 'APPROVED'), filaCcCa(2));
  await cargar(conn, 'dic.csv', contenido);
  conn.db.movs.delete('2'); // como si se hubiera rechazado con la regla anterior
  const r = await cargar(conn, 'dic.csv', contenido);
  assert.ok(r.yaCargado);
  assert.strictEqual(r.agregadas, 1);
  assert.deepStrictEqual([conn.db.movs.get('2').sentido, conn.db.movs.get('2').cuecod, conn.db.movs.get('2').cuecod_destino], ['CC_CA', '11000565', '5001']);
  const otra = await cargar(conn, 'dic.csv', contenido);
  assert.strictEqual(otra.agregadas, 0);
});

test('leerArchivo: encabezado incompleto rechaza el archivo', () => {
  assert.throws(() => bs.leerArchivo('a.csv', 'Comprobante,Monto\n1,2\n', config), (e) => e.statusCode === 400 && /faltan columnas/.test(e.message));
});

test('carga: upsert, sin cambios, archivo ya cargado y auditoría de estados', async () => {
  const conn = conexionFalsa();
  const a = await cargar(conn, 'oct.csv', csv(fila(1, 'PENDING_EXECUTION'), fila(2, 'APPROVED')));
  assert.deepStrictEqual([a.insertadas, a.actualizadas, a.sinCambios], [2, 0, 0]);
  const b = await cargar(conn, 'nov.csv', csv(fila(1, 'APPROVED'), fila(2, 'APPROVED'), fila(3, 'FAILED')));
  assert.deepStrictEqual([b.insertadas, b.actualizadas, b.sinCambios], [1, 1, 1]);
  assert.strictEqual(conn.db.movs.get('1').estado, 'APPROVED');
  assert.deepStrictEqual(conn.db.auditoria.find((x) => x[0] === '1' && x[1] === 'PENDING_EXECUTION'), ['1', 'PENDING_EXECUTION', 'APPROVED']);
  const c = await cargar(conn, 'otra-vez.csv', csv(fila(1, 'PENDING_EXECUTION'), fila(2, 'APPROVED')));
  assert.ok(c.yaCargado); // mismo contenido que oct.csv
});

test('carga: un estado final no vuelve atrás (conflicto informado)', async () => {
  const conn = conexionFalsa();
  await cargar(conn, 'nov.csv', csv(fila(1, 'APPROVED')));
  const r = await cargar(conn, 'viejo.csv', csv(fila(1, 'PENDING_EXECUTION', { creada: '2026-11-16 10:00:00' }) + '\n'));
  assert.strictEqual(r.conflictos.length, 1);
  assert.strictEqual(conn.db.movs.get('1').estado, 'APPROVED');
});

test('carga: el orden de los archivos no cambia el resultado', async () => {
  const viejo = csv(fila(1, 'PENDING_EXECUTION'), fila(2, 'PENDING_EXECUTION'));
  const nuevo = csv(fila(1, 'APPROVED'), fila(2, 'FAILED'), fila(3, 'APPROVED'));
  const x = conexionFalsa();
  await cargar(x, 'v', viejo);
  await cargar(x, 'n', nuevo);
  const y = conexionFalsa();
  await cargar(y, 'n', nuevo);
  await cargar(y, 'v', viejo);
  assert.deepStrictEqual([...x.db.movs.values()].map((m) => [m.comprobante, m.estado]).sort(), [...y.db.movs.values()].map((m) => [m.comprobante, m.estado]).sort());
});

test('carga: si algo falla, el archivo no entra (transacción)', async () => {
  const conn = conexionFalsa();
  conn.fallarEn = '2';
  await assert.rejects(cargar(conn, 'a.csv', csv(fila(1, 'APPROVED'), fila(2, 'APPROVED'))));
  assert.strictEqual(conn.db.movs.size, 0);
  assert.strictEqual(conn.db.cargas.length, 0);
});

test('titular y destinatario: se guardan y, si el archivo ya estaba cargado sin ellos, se completan', async () => {
  const conn = conexionFalsa();
  const contenido = csv(fila(1, 'APPROVED'), fila(2, 'APPROVED'));
  await cargar(conn, 'nov.csv', contenido);
  const guardado = (c) => ['cuit_titular', 'titular', 'destinatario', 'cuit_destinatario'].map((k) => conn.db.movs.get(c)[k]);
  assert.deepStrictEqual(guardado('1'), ['20111111112', 'PEREZ, JUAN', 'COCOS', '30708424478']);
  // Cargados antes de que se guardaran estos datos.
  Object.assign(conn.db.movs.get('1'), { cuit_titular: '', titular: '', destinatario: '', cuit_destinatario: '' });
  Object.assign(conn.db.movs.get('2'), { titular: '' });
  const r = await cargar(conn, 'nov.csv', contenido);
  assert.ok(r.yaCargado);
  assert.strictEqual(r.datosCompletados, 2);
  assert.deepStrictEqual(guardado('1'), ['20111111112', 'PEREZ, JUAN', 'COCOS', '30708424478']);
  assert.deepStrictEqual(guardado('2'), ['20111111112', 'PEREZ, JUAN', 'COCOS', '30708424478']);
  const ops = bs.operacionesDesdeFilas([conn.db.movs.get('1')]);
  assert.deepStrictEqual([ops[0].titular, ops[0].cuit, ops[0].destinatario, ops[0].cuitDestinatario], ['PEREZ, JUAN', '20111111112', 'COCOS', '30708424478']);
});
