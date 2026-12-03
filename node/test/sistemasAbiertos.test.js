'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { evaluar, consultar, QUERY } = require('../lib/sistemasAbiertos');

const fila = (sistcod, estado, fecproceso = '03/12/2026') => ({ sistcod, estado, fecproceso });

test('sistemas abiertos: los 3 en estado 10 con la misma fecha', async () => {
  const r = evaluar([fila(3, 10), fila(4, 10), fila(5, 10)]);
  assert.deepStrictEqual([r.abiertos, r.motivo, r.fechaProceso], [true, '', '03/12/2026']);
  let sql = '';
  await consultar(async (q) => { sql = q; return [fila('3', '10'), fila('4', '10'), fila('5', '10')]; });
  assert.strictEqual(sql, QUERY);
});

test('sistemas no abiertos: dice cuál falta y en qué estado', () => {
  const r = evaluar([fila(3, 10), fila(4, 20), fila(5, 10)]);
  assert.strictEqual(r.abiertos, false);
  assert.strictEqual(r.motivo, 'Los sistemas no están abiertos en Sybase: 4 Plazo Fijo (estado 20).');
  const sinFila = evaluar([fila(3, 10), fila(4, 10)]);
  assert.match(sinFila.motivo, /5 Caja de Ahorro \(sin registro en tgl_fechaproceso\)/);
});

test('sistemas abiertos con fechas de proceso distintas: no se procesa', () => {
  const r = evaluar([fila(3, 10), fila(4, 10, '04/12/2026'), fila(5, 10)]);
  assert.strictEqual(r.abiertos, false);
  assert.match(r.motivo, /no coinciden/);
});
