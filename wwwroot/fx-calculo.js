'use strict';

// Cálculos de la "Conciliación FX" sobre los datos clasificados por el servidor
// (node/lib/fx/conciliar.js). Corre en el navegador y en Node. Importes en centavos.
(function (raiz) {
  const ROJAS = ['Débito/crédito 25034/25035 sin operación en BankService', 'Falta el débito 25034 o el crédito 25035', 'Importe de 25034/25035 distinto a la orden', 'Moneda de 25034/25035 distinta a la orden', 'Más de un 25034 o 25035', '25034/25035 fuera de la Caja de Ahorro', 'Orden con movimientos de compra/venta y 25034/25035', 'Orden BANK con movimientos 25001-25012', 'Faltan movimientos en IBS', 'Movimiento duplicado', 'Importe distinto', 'Cuenta distinta', 'COMPLETED sin registro en IBS', 'Movimiento de otro tipo de operación', 'Operación FAILED con movimientos en IBS', 'Operación en revisión manual con movimientos en IBS', 'Movimiento sin operación en BankService', 'Pendiente sin operación COMPLETED'];
  const AMARILLAS = ['Débito pendiente', 'Débito pendiente con saldo', 'Débito pendiente sin saldo', 'Por contabilizar', 'Operación en revisión manual'];

  // Indicadores de un lado (BUY / SELL) para el día (fecha de la orden en BankService).
  function indicadores(datos, dia, ladoDef) {
    const lado = ladoDef.lado;
    const ok = (f) => !dia || f === dia;
    const ordenes = datos.ordenes.filter((o) => o.side === lado && ok(o.fecha));
    const bs = { completadas: 0, ars: 0, usd: 0, completas: 0, pendientes: 0, incompletas: 0, sinRegistro: 0, porContabilizar: 0, failed: 0, revision: 0, noCompletadasEnIbs: 0, pendArs: 0, pendUsd: 0, pendArsN: 0, pendUsdN: 0 };
    // Por movimiento: lo que BankService espera y lo que falta "con explicación" (pendiente o por contabilizar).
    const esperado = {};
    for (const m of ladoDef.movs) esperado[m.cod] = { n: 0, importe: 0, nExplicado: 0, importeExplicado: 0 };
    for (const o of ordenes) {
      if (o.clase === 'ignorada') continue; // ABANDONED sin movimientos: no se tiene en cuenta
      if (o.clase === 'extra') continue; // sin 25001-25012: va en la sección 25034/25035 de su side
      if (o.status === 'FAILED') bs.failed++;
      else if (o.status !== 'COMPLETED') bs.revision++;
      if (o.clase === 'noCompletadaEnIbs') bs.noCompletadasEnIbs++;
      if (o.status !== 'COMPLETED') continue;
      bs.completadas++;
      bs.ars += o.ars;
      bs.usd += o.usd;
      if (o.clase === 'completa') bs.completas++;
      else if (o.clase === 'pendiente') {
        bs.pendientes++;
        bs.pendArs += o.pendienteArs || 0;
        bs.pendUsd += o.pendienteUsd || 0;
        // Cantidad de órdenes con algún débito pendiente en cada moneda.
        if ((o.pendientesMov || []).some((p) => p.moneda === 'ARS')) bs.pendArsN++;
        if ((o.pendientesMov || []).some((p) => p.moneda === 'USD')) bs.pendUsdN++;
      }
      else if (o.clase === 'incompleta') bs.incompletas++;
      else if (o.clase === 'sinRegistro') bs.sinRegistro++;
      else if (o.clase === 'porContabilizar') bs.porContabilizar++;
      const pend = new Set((o.pendientesMov || []).map((p) => p.cod));
      for (const m of ladoDef.movs) {
        const imp = m.moneda === 'USD' ? o.usd : o.ars;
        esperado[m.cod].n++;
        esperado[m.cod].importe += imp;
        if (pend.has(m.cod) || o.clase === 'porContabilizar') { esperado[m.cod].nExplicado++; esperado[m.cod].importeExplicado += imp; }
      }
    }
    // IBS: movimientos de órdenes COMPLETED de BankService, en el día de la orden (los de
    // órdenes FAILED o en revisión van aparte, en su indicador y en excepciones).
    const ibs = {};
    for (const m of ladoDef.movs) ibs[m.cod] = { n: 0, importe: 0 };
    let manuales = 0;
    let posteriores = 0;
    // Movimientos de IBS cuyo comprobante no figura en BankService FX: diferencia.
    const sinOrden = { comprobantes: new Set(), n: 0, ARS: 0, USD: 0 };
    // Movimientos de órdenes fondeadas por el banco (BANK, van a 25034/25035).
    const deBank = { comprobantes: new Set(), n: 0 };
    for (const m of datos.movimientos) {
      if (m.lado === lado && m.deOrdenBank && ok(m.fechaFiltro || m.fecha)) {
        deBank.comprobantes.add(m.comprobante);
        deBank.n++;
      }
      if (m.lado === lado && !m.conOperacion && ok(m.fechaFiltro || m.fecha)) {
        sinOrden.comprobantes.add(m.comprobante);
        sinOrden.n++;
        sinOrden[m.monedaEsperada === 'USD' ? 'USD' : 'ARS'] += m.importe;
      }
      // Manuales: los del lado en el día cuyo comprobante no está en BankService FX.
      if (m.lado === lado && m.manual && !m.conOperacion && ok(m.fechaFiltro || m.fecha)) manuales++;
      if (m.lado !== lado || !m.completada || !ok(m.fechaFiltro || m.fecha) || !ibs[m.movcod]) continue;
      ibs[m.movcod].n++;
      ibs[m.movcod].importe += m.importe;
      if (m.posterior) posteriores++;
    }
    const pendientes = datos.pendientes.filter((p) => p.lado === lado && ok(p.fecha));
    const comparar = (valor, total, explicado) => (valor === total ? 'ok' : explicado > 0 && valor + explicado === total ? 'warn' : 'err');
    const colores = {};
    for (const m of ladoDef.movs) {
      const e = esperado[m.cod];
      colores[m.cod] = { n: comparar(ibs[m.cod].n, e.n, e.nExplicado), importe: comparar(ibs[m.cod].importe, e.importe, e.importeExplicado) };
    }
    const excepciones = datos.excepciones.filter((x) => x.lado === lado && ok(x.fecha));
    // Débitos pendientes del día por moneda (la del movimiento).
    const monedaDe = new Map(ladoDef.movs.map((m) => [m.cod, m.moneda]));
    const pendDia = { ARS: { n: 0, importe: 0 }, USD: { n: 0, importe: 0 } };
    for (const p of pendientes) {
      const mon = monedaDe.get(p.movcod) || 'ARS';
      pendDia[mon].n++;
      pendDia[mon].importe += p.importe;
    }
    return { lado, bs, ibs, esperado, colores, pendientes, pendDia, manuales, posteriores, sinOrden: { ...sinOrden, comprobantes: sinOrden.comprobantes.size }, deBank: { n: deBank.n, comprobantes: deBank.comprobantes.size }, excepciones };
  }

  const peor = (...cs) => (cs.includes('err') ? 'err' : cs.includes('warn') ? 'warn' : cs.every((c) => c === 'ok') ? 'ok' : '');

  // Color de cada indicador con color (ok / warn / err); los mismos que pinta la pantalla.
  function estados(ind, ladoDef) {
    const { bs, colores } = ind;
    const dif = bs.incompletas + bs.sinRegistro;
    return {
      movs: Object.fromEntries(ladoDef.movs.map((m) => [m.cod, peor(colores[m.cod].n, colores[m.cod].importe)])),
      completas: bs.completas === bs.completadas ? 'ok' : '',
      conPendiente: bs.pendientes ? 'warn' : 'ok',
      faltantes: dif ? 'err' : bs.porContabilizar ? 'warn' : 'ok',
      noCompletadas: bs.noCompletadasEnIbs ? 'err' : 'ok',
      sinOrden: ind.sinOrden.comprobantes ? 'err' : 'ok',
      deBank: ind.deBank && ind.deBank.comprobantes ? 'err' : 'ok',
    };
  }

  // Semáforo de un lado: el color del peor indicador (rojo > amarillo > verde).
  function semaforo(ind, ladoDef) {
    const e = estados(ind, ladoDef);
    const { bs } = ind;
    const rojos = [];
    const amarillos = [];
    for (const m of ladoDef.movs) {
      if (e.movs[m.cod] === 'err') rojos.push(`${m.cod} (${m.nombre}) no coincide con BankService`);
      else if (e.movs[m.cod] === 'warn') amarillos.push(`${m.cod} (${m.nombre}): la diferencia son pendientes o por contabilizar`);
    }
    if (e.faltantes === 'err') rojos.push(`${bs.incompletas + bs.sinRegistro} orden(es) con movimientos faltantes`);
    else if (e.faltantes === 'warn') amarillos.push(`${bs.porContabilizar} orden(es) por contabilizar`);
    if (e.sinOrden === 'err') rojos.push(`${ind.sinOrden.comprobantes} comprobante(s) de IBS que no figuran en BankService FX`);
    if (e.deBank === 'err') rojos.push(`${ind.deBank.comprobantes} orden(es) BANK con movimientos 25001-25012`);
    if (e.noCompletadas === 'err') rojos.push(`${bs.noCompletadasEnIbs} orden(es) FAILED o en revisión con movimientos en IBS`);
    if (e.conPendiente === 'warn') amarillos.push(`${bs.pendientes} orden(es) con débito pendiente`);
    const color = rojos.length ? 'rojo' : amarillos.length ? 'amarillo' : 'verde';
    return { color, motivos: rojos.length || amarillos.length ? [...rojos, ...amarillos] : ['Todo OK'] };
  }

  // Sección 25034 (débito) / 25035 (crédito) de un side (def = config.extras[i]): las
  // órdenes COMPLETED del día sin movimientos de compra/venta (clase 'extra') y los
  // 25034/25035 de esa sección, por movimiento y moneda.
  function indicadoresExtra(datos, dia, def, movsExtra) {
    const ok = (f) => !dia || f === dia;
    const mx = movsExtra || { debito: { cod: '25034', nombre: 'Débito' }, credito: { cod: '25035', nombre: 'Crédito' } };
    const vacio = () => ({ n: 0, importe: 0 });
    const por = {};
    for (const cod of [mx.debito.cod, mx.credito.cod]) for (const mon of ['ARS', 'USD']) por[`${cod}|${mon}`] = vacio();
    const lista = (datos.extras || []).filter((x) => x.lado === def.lado && ok(x.fechaFiltro || x.fecha));
    const sinOp = new Set();
    let porTicket = 0;
    // Por movimiento y moneda solo los que cruzan por comprobante (o ticket) con una orden
    // de esta sección; los demás van en "sin operación" y en "Otros 25034/25035 a revisar".
    for (const x of lista) {
      if (!x.conOperacion) sinOp.add(x.comprobante);
      if (!x.enSeccion) continue;
      const k = `${x.movcod}|${x.moneda}`;
      if (!por[k]) por[k] = vacio();
      por[k].n++;
      por[k].importe += x.importe;
    }
    const bs = { completadas: 0, ars: 0, usd: 0, ok: 0, diferencias: 0, pendientes: 0, sinRegistro: 0, porContabilizar: 0 };
    // Lo que BankService espera de cada movimiento (débito en monedaDebito, crédito en monedaCredito).
    const esperado = { [mx.debito.cod]: vacio(), [mx.credito.cod]: vacio() };
    const ordenes = (datos.ordenes || []).filter((o) => o.clase === 'extra' && o.side === def.side && ok(o.fecha));
    const conTicket = new Set();
    for (const o of ordenes) {
      bs.completadas++;
      bs.ars += o.ars;
      bs.usd += o.usd;
      const e = o.extraEstado;
      if (e === 'ok') bs.ok++;
      else if (e === 'pendiente') bs.pendientes++;
      else if (e === 'sinRegistro') bs.sinRegistro++;
      else if (e === 'porContabilizar') bs.porContabilizar++;
      else bs.diferencias++;
      const imp = (mon) => (mon === 'USD' ? o.usd : o.ars);
      esperado[mx.debito.cod].n++;
      esperado[mx.debito.cod].importe += imp(def.monedaDebito);
      esperado[mx.credito.cod].n++;
      esperado[mx.credito.cod].importe += imp(def.monedaCredito);
    }
    for (const x of lista) if (x.encontradoPor === 'ticket') conTicket.add(x.ordenId);
    porTicket = conTicket.size;
    const pendientes = (datos.pendientes || []).filter((p) => p.lado === def.lado && ok(p.fecha));
    const excepciones = datos.excepciones.filter((e) => e.lado === def.lado && ok(e.fecha));
    // 25034/25035 de órdenes que no van en esta sección: con movimientos de compra/venta,
    // FAILED o en revisión; y débitos pendientes sin orden COMPLETED.
    const OTRAS = ['Orden con movimientos de compra/venta y 25034/25035', 'Operación FAILED con movimientos en IBS', 'Operación en revisión manual con movimientos en IBS', 'Pendiente sin operación COMPLETED'];
    const otras = excepciones.filter((e) => OTRAS.includes(e.tipo)).length;
    const ibsDe = (cod, mon) => por[`${cod}|${mon}`] || vacio();
    // Color de un movimiento (25034 o 25035 en la moneda de la sección), comprobante por
    // comprobante: rojo si alguna orden de la sección tiene esa pata faltante o con
    // diferencia; amarillo si lo que falta está en pendientes o por contabilizar; verde si
    // todo cruza y además coinciden cantidad e importe.
    const estadoPata = {};
    for (const cod of [mx.debito.cod, mx.credito.cod]) {
      const e = { ok: 0, err: 0, warn: 0 };
      for (const o of ordenes) {
        const st = (o.extraPatas || {})[cod];
        if (st === 'ok') e.ok++;
        else if (st === 'pendiente' || st === 'porContabilizar') e.warn++;
        else e.err++;
      }
      estadoPata[cod] = e;
    }
    const colorMov = (cod, mon) => {
      const v = ibsDe(cod, mon);
      const e = estadoPata[cod];
      if (e.err) return 'err';
      if (e.warn) return 'warn';
      return v.n === esperado[cod].n && v.importe === esperado[cod].importe ? 'ok' : 'err';
    };
    const colores = {
      deb: colorMov(mx.debito.cod, def.monedaDebito),
      cre: colorMov(mx.credito.cod, def.monedaCredito),
      ok: bs.ok === bs.completadas ? 'ok' : '',
      diferencias: bs.diferencias + bs.sinRegistro ? 'err' : bs.porContabilizar ? 'warn' : 'ok',
      pendientes: bs.pendientes ? 'warn' : 'ok',
      sinOperacion: sinOp.size ? 'err' : 'ok',
      otras: otras ? 'err' : 'ok',
    };
    return { lado: def.lado, por, esperado, estadoPata, bs, porTicket, sinOperacion: sinOp.size, otras, pendientes, colores, excepciones, deb: mx.debito.cod, cre: mx.credito.cod };
  }

  // Semáforo de una sección 25034/25035: el color del peor indicador.
  function semaforoExtra(ind) {
    const rojos = [];
    const amarillos = [];
    const { bs, colores } = ind;
    if (colores.deb === 'err') rojos.push(`Débitos ${ind.deb} no coinciden con BankService`);
    if (colores.cre === 'err') rojos.push(`Créditos ${ind.cre} no coinciden con BankService`);
    if (bs.diferencias) rojos.push(`${bs.diferencias} orden(es) con diferencias en 25034/25035`);
    if (bs.sinRegistro) rojos.push(`${bs.sinRegistro} orden(es) COMPLETED sin registro en IBS`);
    if (ind.sinOperacion) rojos.push(`${ind.sinOperacion} comprobante(s) de 25034/25035 sin operación en BankService`);
    if (ind.otras) rojos.push(`${ind.otras} 25034/25035 de órdenes con compra/venta, FAILED, en revisión o pendientes sin orden`);
    if (bs.pendientes) amarillos.push(`${bs.pendientes} orden(es) con débito pendiente`);
    if (bs.porContabilizar) amarillos.push(`${bs.porContabilizar} orden(es) por contabilizar`);
    const color = rojos.length ? 'rojo' : amarillos.length ? 'amarillo' : 'verde';
    return { color, motivos: rojos.length || amarillos.length ? [...rojos, ...amarillos] : ['Todo OK'] };
  }

  const api = { indicadores, estados, semaforo, indicadoresExtra, semaforoExtra, ROJAS, AMARILLAS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else raiz.FxCalculo = api;
})(typeof window !== 'undefined' ? window : globalThis);
