'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { comparar, leerFilas, QUERY, TABLA_PENDIENTES, TABLA_CUENTAS } = require('../lib/pfDebitosPendientes');

// Conexión falsa: guarda lo insertado y resuelve el JOIN en memoria.
function conexionFalsa() {
  const t = { pend: [], cuentas: [] };
  const sqls = [];
  return {
    sqls,
    released: false,
    async query(sql, params) {
      sqls.push(sql.replace(/\s+/g, ' ').trim());
      if (sql.startsWith(`INSERT INTO ${TABLA_PENDIENTES}`)) t.pend.push(...params[0]);
      else if (sql.startsWith(`INSERT INTO ${TABLA_CUENTAS}`)) t.cuentas.push(...params[0].map((x) => x[0]));
      else if (sql.trim().startsWith('SELECT')) {
        return [t.pend.filter((p) => t.cuentas.includes(p[0])).map(([cuecod, movcod, comprobante, importe, fecha_origen, descripcion]) => ({ cuecod, movcod, comprobante, importe, fecha_origen, descripcion }))];
      }
      return [[]];
    },
    release() { this.released = true; },
  };
}

test('débitos pendientes: solo las Cajas de Ahorro del archivo, y las tablas temporales se eliminan', async () => {
  const conn = conexionFalsa();
  let sql = '';
  const r = await comparar({
    cuentas: ['1001', '1002', '1002', ''],
    querySybase: async (q) => {
      sql = q;
      return [
        { cuecod: '1001', movcod: '24702', descdet: 'x', comnro: '55', importedeb: '1500.50', fecorigen: '05/12/2026' },
        { cuecod: '1001.0', movcod: '1', descdet: '', comnro: '56', importedeb: '-100', fecorigen: '06/12/2026' },
        { cuecod: '9999', movcod: '1', descdet: '', comnro: '57', importedeb: '10', fecorigen: '06/12/2026' },
      ];
    },
    obtenerConexion: async () => conn,
  });
  assert.strictEqual(sql, QUERY);
  assert.deepStrictEqual(Object.keys(r.porCuenta), ['1001']);
  assert.deepStrictEqual([r.porCuenta['1001'].n, r.porCuenta['1001'].importe, r.pendientesSybase, r.cuentasArchivo], [2, 160050, 3, 2]);
  assert.ok(conn.released);
  const drops = conn.sqls.filter((s) => s.startsWith('DROP TEMPORARY TABLE'));
  assert.strictEqual(drops.length, 4); // 2 antes de crear y 2 al terminar
  assert.match(conn.sqls[conn.sqls.length - 1], new RegExp(`DROP TEMPORARY TABLE IF EXISTS ${TABLA_CUENTAS}`));
});

test('débitos pendientes: si falla el cruce, igual se eliminan las tablas', async () => {
  const conn = conexionFalsa();
  const q = conn.query.bind(conn);
  conn.query = async (sql, p) => { if (sql.trim().startsWith('SELECT')) throw new Error('falla'); return q(sql, p); };
  await assert.rejects(comparar({ cuentas: ['1'], querySybase: async () => [], obtenerConexion: async () => conn }), /falla/);
  assert.ok(conn.released);
  assert.ok(conn.sqls.slice(-2).every((s) => s.startsWith('DROP TEMPORARY TABLE')));
});

test('leerFilas: normaliza cuenta, importe en centavos y fecha', () => {
  assert.deepStrictEqual(leerFilas([{ cuecod: '00123', movcod: '24702', comnro: '9', importedeb: '10,5', fecorigen: '01/12/2026', descdet: ' a  b ' }]),
    [{ cuecod: '123', movcod: '24702', comprobante: '9', importe: 1050, fechaOrigen: '2026-12-01', descripcion: 'a b' }]);
});
