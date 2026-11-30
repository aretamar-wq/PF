'use strict';

// Reglas de la Conciliación FX (función pura). BankService manda: cada orden COMPLETED
// del día tiene que tener en IBS sus 6 movimientos (comprobante = receiptNumber), por los
// importes de la orden: los de pesos por el importe en pesos y los de dólares por el
// importe en dólares. Lo que falta y está en débitos pendientes es amarillo; lo demás,
// diferencia. Importes en centavos (mismos centavos = igual, tolerancia 0,005).

const TIPOS = {
  FALTAN: 'Faltan movimientos en IBS',
  PENDIENTE: 'Débito pendiente',
  PENDIENTE_CON_SALDO: 'Débito pendiente con saldo',
  PENDIENTE_SIN_SALDO: 'Débito pendiente sin saldo',
  DUPLICADO: 'Movimiento duplicado',
  IMPORTE: 'Importe distinto',
  CUENTA: 'Cuenta distinta',
  SIN_REGISTRO: 'COMPLETED sin registro en IBS',
  POR_CONTABILIZAR: 'Por contabilizar',
  OTRO_LADO: 'Movimiento de otro tipo de operación',
  FAILED_CON_MOV: 'Operación FAILED con movimientos en IBS',
  REVISION_CON_MOV: 'Operación en revisión manual con movimientos en IBS',
  REVISION: 'Operación en revisión manual',
  SIN_OPERACION: 'Movimiento sin operación en BankService',
  PEND_SIN_OPERACION: 'Pendiente sin operación COMPLETED',
  EXTRA_SIN_OPERACION: 'Débito/crédito 25034/25035 sin operación en BankService',
  EXTRA_FALTA: 'Falta el débito 25034 o el crédito 25035',
  EXTRA_IMPORTE: 'Importe de 25034/25035 distinto a la orden',
  EXTRA_MONEDA: '25034 y 25035 en la misma moneda',
  EXTRA_DUPLICADO: 'Más de un 25034 o 25035',
  EXTRA_CUENTA: '25034/25035 fuera de la Caja de Ahorro',
  MANUAL: 'Movimiento manual',
};
// Rojas (diferencias) y amarillas (pendientes / a revisar); el resto es informativo.
const ROJAS = [TIPOS.EXTRA_SIN_OPERACION, TIPOS.EXTRA_FALTA, TIPOS.EXTRA_IMPORTE, TIPOS.EXTRA_MONEDA, TIPOS.EXTRA_DUPLICADO, TIPOS.EXTRA_CUENTA, TIPOS.FALTAN, TIPOS.DUPLICADO, TIPOS.IMPORTE, TIPOS.CUENTA, TIPOS.SIN_REGISTRO, TIPOS.OTRO_LADO, TIPOS.FAILED_CON_MOV, TIPOS.REVISION_CON_MOV, TIPOS.SIN_OPERACION, TIPOS.PEND_SIN_OPERACION];
const AMARILLAS = [TIPOS.PENDIENTE, TIPOS.PENDIENTE_CON_SALDO, TIPOS.PENDIENTE_SIN_SALDO, TIPOS.POR_CONTABILIZAR, TIPOS.REVISION];

const pesos = (c) => (c / 100).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dinero = (moneda, c) => `${moneda === 'USD' ? 'US$' : '$'} ${pesos(c)}`;
const dmy = (iso) => String(iso || '').slice(0, 10).split('-').reverse().join('/');

function conciliar({ movimientos: todosMovs, pendientes, ordenes, config }) {
  // Los 25034/25035 (config.extras) se concilian aparte (ver más abajo).
  const extrasDef = config.extras || { movs: [] };
  const codExtra = new Map(extrasDef.movs.map((m) => [m.cod, m]));
  const movimientos = todosMovs.filter((m) => !codExtra.has(m.movcod));
  const movsExtra = todosMovs.filter((m) => codExtra.has(m.movcod));
  const proceso = new Set((config.usuariosProceso || []).map(String));
  const ladoDe = new Map(config.lados.map((l) => [l.lado, l]));
  const ladoDeMov = new Map();
  const defMov = new Map();
  for (const l of config.lados) for (const m of l.movs) { ladoDeMov.set(m.cod, l); defMov.set(m.cod, m); }

  // Órdenes con comprobante (las FAILED no tienen: nunca llegan a IBS).
  const ops = new Map();
  for (const o of ordenes) if (o.comprobante) ops.set(o.comprobante, o);
  // Por número de ticket (ticketNumber): para los 25034/25035 que no están por comprobante.
  const opsTicket = new Map();
  for (const o of ordenes) if (o.ticket && !opsTicket.has(o.ticket)) opsTicket.set(o.ticket, o);
  const ordenDeExtra = (comprobante) => {
    if (ops.has(comprobante)) return { o: ops.get(comprobante), por: 'comprobante' };
    if (opsTicket.has(comprobante)) return { o: opsTicket.get(comprobante), por: 'ticket' };
    return { o: null, por: '' };
  };
  const monedaDe = (moncod) => Object.keys(config.monedas || {}).find((k) => String(config.monedas[k]) === String(Number(moncod))) || String(moncod);
  const delPeriodo = movimientos.filter((m) => !m.posterior);
  const mayorComprobante = delPeriodo.reduce((max, m) => Math.max(max, Number(m.comprobante) || 0), 0);
  const ultimoDiaIbs = delPeriodo.reduce((max, m) => (m.fecha > max ? m.fecha : max), '');

  const movs = movimientos.map((m) => {
    const o = ops.get(m.comprobante);
    const lado = ladoDeMov.get(m.movcod);
    return {
      ...m,
      lado: lado ? lado.lado : '',
      monedaEsperada: defMov.has(m.movcod) ? defMov.get(m.movcod).moneda : '',
      fechaFiltro: o && o.fecha ? o.fecha : m.fecha,
      conOperacion: !!o,
      completada: !!(o && o.status === 'COMPLETED'),
      manual: !proceso.has(String(m.usuario)),
    };
  });
  const movsPorComp = new Map();
  for (const m of movs) {
    if (!movsPorComp.has(m.comprobante)) movsPorComp.set(m.comprobante, []);
    movsPorComp.get(m.comprobante).push(m);
  }
  const pendPorComp = new Map();
  for (const p of pendientes) {
    if (!pendPorComp.has(p.comprobante)) pendPorComp.set(p.comprobante, []);
    pendPorComp.get(p.comprobante).push(p);
  }

  // Cuenta de Cocos Capital S.A. de cada movimiento: es la misma para todas las
  // órdenes, se toma la más frecuente de ese movcod en lo traído de IBS.
  const cuentaCocos = new Map();
  {
    const cuenta = new Map();
    for (const m of movs) {
      const def = defMov.get(m.movcod);
      if (!def || def.titular !== 'cocos') continue;
      const k = `${m.movcod}|${m.cuecod}`;
      cuenta.set(k, (cuenta.get(k) || 0) + 1);
    }
    const mejor = new Map();
    for (const [k, n] of cuenta) {
      const [cod, cue] = k.split('|');
      if (!mejor.has(cod) || n > mejor.get(cod).n) mejor.set(cod, { cue, n });
    }
    for (const [cod, x] of mejor) cuentaCocos.set(cod, x.cue);
  }
  // CUIT del titular del movimiento: el del cliente de la orden o el fijo (Cocos Capital S.A.).
  const cuitDe = (cod, o) => {
    const t = defMov.has(cod) ? defMov.get(cod).titular : '';
    return t === 'cliente' ? o.cuit : (config.cuitTitulares || {})[t] || '';
  };
  // Titular del movimiento: el nombre del cliente de la orden o el titular fijo (Cocos Capital S.A.).
  const titularDe = (cod, o) => {
    const t = defMov.has(cod) ? defMov.get(cod).titular : '';
    if (t === 'cliente') return (o && o.nombre) || (config.titulares || {}).cliente || '';
    return (config.titulares || {})[t] || '';
  };

  const excepciones = [];
  const exc = (tipo, datos) => excepciones.push({ tipo, comprobante: '', lado: '', titular: '', movcod: '', cuit: '', cuenta: '', moneda: '', fecha: '', importe: null, usuario: '', estadoBs: '', detalle: '', ...datos });

  const clasificadas = ordenes.map((o) => {
    const lado = ladoDe.get(o.side);
    const r = { ...o, clase: '', faltan: [], pendientesMov: [] };
    const propios = (movsPorComp.get(o.comprobante) || []);
    // Cuenta del cliente: la de un movimiento de cliente (no la de un puente).
    const pends = (pendPorComp.get(o.comprobante) || []);
    // Cuenta del cliente en una moneda: la de un movimiento de cliente de esa moneda
    // (no la de un puente) o, si no hay, la de un débito pendiente de esa moneda. El
    // cliente tiene una cuenta en pesos y otra en dólares: no se mezclan.
    // Los movimientos con cuenta fija (25001, 25012 en 11000524; 25006, 25007 en
    // 11000525) no sirven para saber la cuenta del cliente.
    const esDeCliente = (cod) => defMov.has(cod) && defMov.get(cod).titular === 'cliente';
    const cuentaFija = (cod) => (defMov.has(cod) && defMov.get(cod).cuentaFija) || '';
    const cuentaCliente = (moneda) => {
      const m = propios.find((x) => esDeCliente(x.movcod) && !cuentaFija(x.movcod) && defMov.get(x.movcod).moneda === moneda);
      if (m) return m.cuecod;
      const p = pends.find((x) => defMov.has(x.movcod) && !cuentaFija(x.movcod) && defMov.get(x.movcod).moneda === moneda);
      return p ? p.cuecod : '';
    };
    const base = { comprobante: o.comprobante || o.id, lado: o.side, titular: o.nombre || '', cuit: o.cuit, cuenta: cuentaCliente('ARS'), fecha: o.fecha, estadoBs: o.status, importe: o.ars, moneda: 'ARS' };
    const ignorada = (config.estadosIgnorados || []).includes(o.status);
    if (ignorada && propios.length === 0) {
      r.clase = 'ignorada'; // ABANDONED: no se tiene en cuenta
      return r;
    }
    if (o.status !== 'COMPLETED') {
      if (propios.length > 0) {
        r.clase = 'noCompletadaEnIbs';
        exc(o.status === 'FAILED' ? TIPOS.FAILED_CON_MOV : TIPOS.REVISION_CON_MOV, { ...base, usuario: propios[0].usuario, detalle: `BankService la tiene ${o.status} e IBS tiene ${propios.length} movimiento(s): ${propios.map((m) => `${m.movcod} ${dinero(m.monedaEsperada, m.importe)} (${dmy(m.fecha)})`).join(', ')}.` });
      } else if (o.status !== 'FAILED') {
        exc(TIPOS.REVISION, { ...base, detalle: `BankService la tiene ${o.status} (creada el ${o.creada}).${o.failReason ? ` ${o.failReason}.` : ''}` });
      }
      return r;
    }
    // COMPLETED: los 6 movimientos de su lado, por los importes de la orden.
    const esperado = (mon) => (mon === 'USD' ? o.usd : o.ars);
    const otros = propios.filter((m) => m.lado !== o.side);
    if (otros.length > 0) exc(TIPOS.OTRO_LADO, { ...base, usuario: otros[0].usuario, detalle: `La orden es ${o.side} y IBS tiene movimientos ${otros.map((m) => m.movcod).join(', ')} de la otra operación.` });
    for (const def of lado.movs) {
      const lista = propios.filter((m) => m.movcod === def.cod);
      if (lista.length === 0) {
        const pend = pends.find((p) => p.movcod === def.cod);
        if (pend) r.pendientesMov.push({ cod: def.cod, moneda: def.moneda, importe: pend.importe, motivo: pend.motivo, fechaOrigen: pend.fechaOrigen, cuecod: pend.cuecod, saldo: pend.saldo || null });
        else r.faltan.push(def.cod);
        continue;
      }
      if (lista.length > 1) exc(TIPOS.DUPLICADO, { ...base, movcod: def.cod, titular: titularDe(def.cod, o), cuit: cuitDe(def.cod, o), cuenta: lista[0].cuecod, moneda: def.moneda, importe: lista.reduce((s, m) => s + m.importe, 0), usuario: lista[0].usuario, detalle: `${lista.length} movimientos ${def.cod} (${def.nombre}): ${lista.map((m) => `${dinero(def.moneda, m.importe)} del ${dmy(m.fecha)}`).join(', ')}.` });
      for (const m of lista) {
        if (cuentaFija(def.cod) && String(m.cuecod) !== cuentaFija(def.cod)) {
          exc(TIPOS.CUENTA, { ...base, movcod: def.cod, titular: titularDe(def.cod, o), cuit: cuitDe(def.cod, o), moneda: def.moneda, cuenta: m.cuecod, importe: m.importe, usuario: m.usuario, detalle: `El ${def.cod} (${def.nombre}) está en la cuenta ${m.cuecod} y tiene que ir en la ${cuentaFija(def.cod)}.` });
        }
        if (m.importe !== esperado(def.moneda)) exc(TIPOS.IMPORTE, { ...base, movcod: def.cod, titular: titularDe(def.cod, o), cuit: cuitDe(def.cod, o), moneda: def.moneda, cuenta: m.cuecod, importe: m.importe, usuario: m.usuario, detalle: `${def.cod} (${def.nombre}) por ${dinero(def.moneda, m.importe)} y la orden es de ${dinero(def.moneda, esperado(def.moneda))}.` });
      }
    }
    const conMovs = propios.some((m) => m.lado === o.side);
    for (const p of r.pendientesMov) {
      // Con el saldo de la cuenta consultado: pendiente con saldo (se puede debitar) o sin saldo.
      const tipoPend = p.saldo ? (p.saldo.conSaldo ? TIPOS.PENDIENTE_CON_SALDO : TIPOS.PENDIENTE_SIN_SALDO) : TIPOS.PENDIENTE;
      exc(tipoPend, { ...base, movcod: p.cod, titular: titularDe(p.cod, o), cuit: cuitDe(p.cod, o), cuenta: p.cuecod || base.cuenta, moneda: p.moneda, importe: p.importe, detalle: `Falta el ${p.cod} en IBS: está en débitos pendientes desde el ${dmy(p.fechaOrigen) || 'sin fecha'} por ${dinero(p.moneda, p.importe)} (${p.motivo || 'sin motivo'}).${p.saldo ? ` ${p.saldo.texto}` : ''}` });
    }
    if (!conMovs && r.pendientesMov.length === 0) {
      if ((Number(o.comprobante) || 0) < mayorComprobante || (ultimoDiaIbs && o.fecha < ultimoDiaIbs)) {
        r.clase = 'sinRegistro';
        // Un renglón por cada pata (movimiento) que falta, con su titular, cuenta,
        // moneda e importe.
        for (const def of lado.movs) {
          exc(TIPOS.SIN_REGISTRO, {
            ...base,
            movcod: def.cod,
            titular: titularDe(def.cod, o),
            cuit: cuitDe(def.cod, o),
            cuenta: cuentaFija(def.cod) || (esDeCliente(def.cod) ? cuentaCliente(def.moneda) : cuentaCocos.get(def.cod) || ''),
            moneda: def.moneda,
            importe: esperado(def.moneda),
            detalle: `Falta el ${def.cod} (${def.nombre}) por ${dinero(def.moneda, esperado(def.moneda))}. IBS no tiene ninguno de los movimientos de la orden ni débitos pendientes.`,
          });
        }
      } else {
        r.clase = 'porContabilizar';
        exc(TIPOS.POR_CONTABILIZAR, { ...base, detalle: `Faltan sus movimientos en IBS: el comprobante es posterior al mayor de IBS (${mayorComprobante}), todavía puede contabilizarse.` });
      }
      return r;
    }
    if (r.faltan.length > 0) {
      r.clase = 'incompleta';
      // Una excepción por cada movimiento que falta, con su moneda, el importe que
      // corresponde según la orden y la cuenta (la del cliente, si es de cliente).
      // Los que están en débitos pendientes no se cuentan acá (tienen su propia excepción).
      const presentes = propios.filter((m) => m.lado === o.side).map((m) => m.movcod);
      for (const cod of r.faltan) {
        const def = defMov.get(cod);
        exc(TIPOS.FALTAN, {
          ...base,
          movcod: cod,
          titular: titularDe(cod, o),
          // Cuenta y CUIT del titular del movimiento: el cliente o Cocos Capital S.A.
          cuit: cuitDe(cod, o),
          cuenta: cuentaFija(cod) || (esDeCliente(cod) ? cuentaCliente(def.moneda) : cuentaCocos.get(cod) || ''),
          moneda: def.moneda,
          importe: esperado(def.moneda),
          usuario: (propios[0] || {}).usuario || '',
          detalle: `Falta el ${cod} (${def.nombre}) por ${dinero(def.moneda, esperado(def.moneda))}. IBS tiene ${[...new Set(presentes)].sort().join(', ') || 'ninguno'}.`,
        });
      }
    } else if (r.pendientesMov.length > 0) {
      r.clase = 'pendiente';
      r.pendienteArs = r.pendientesMov.filter((p) => p.moneda === 'ARS').reduce((s, p) => s + p.importe, 0);
      r.pendienteUsd = r.pendientesMov.filter((p) => p.moneda === 'USD').reduce((s, p) => s + p.importe, 0);
    } else {
      r.clase = 'completa';
    }
    return r;
  });

  // Movimientos de IBS sin orden en BankService (uno por comprobante) y manuales: un
  // movimiento manual se informa solo si su comprobante no está en BankService FX.
  for (const [comprobante, lista] of movsPorComp) {
    const m0 = lista[0];
    if (!ops.has(comprobante)) {
      exc(TIPOS.SIN_OPERACION, { comprobante, lado: m0.lado, cuenta: m0.cuecod, moneda: m0.monedaEsperada, fecha: m0.fecha, importe: m0.importe, usuario: m0.usuario, detalle: `El comprobante no figura en la base de BankService FX (MariaDB) e IBS tiene ${lista.length} movimiento(s): ${lista.map((m) => `${m.movcod} ${dinero(m.monedaEsperada, m.importe)} (cuenta ${m.cuecod})`).join(', ')}.` });
    }
    const manuales = ops.has(comprobante) ? [] : lista.filter((m) => m.manual);
    if (manuales.length > 0) {
      const o = ops.get(comprobante);
      exc(TIPOS.MANUAL, { comprobante, lado: m0.lado, cuit: o ? o.cuit : '', cuenta: manuales[0].cuecod, moneda: manuales[0].monedaEsperada, fecha: m0.fechaFiltro, importe: manuales[0].importe, usuario: manuales[0].usuario, estadoBs: o ? o.status : '', detalle: `${manuales.length} movimiento(s) cargado(s) por el usuario ${manuales[0].usuario} (no es de proceso): ${manuales.map((m) => m.movcod).join(', ')}. Informativo.` });
    }
  }
  // Débitos pendientes sin orden COMPLETED.
  const pendientesOut = pendientes.map((p) => {
    const esExtra = codExtra.has(p.movcod);
    const o = esExtra ? ordenDeExtra(p.comprobante).o : ops.get(p.comprobante);
    const ok = !!(o && o.status === 'COMPLETED');
    const ladoP = esExtra ? extrasDef.lado : (ladoDeMov.get(p.movcod) || {}).lado || '';
    if (!ok) {
      exc(TIPOS.PEND_SIN_OPERACION, { comprobante: p.comprobante, lado: ladoP, cuit: o ? o.cuit : '', cuenta: p.cuecod, moneda: (defMov.get(p.movcod) || {}).moneda || '', fecha: o ? o.fecha : p.fechaOrigen, importe: p.importe, estadoBs: o ? o.status : '', detalle: `Débito pendiente ${p.movcod} del ${dmy(p.fechaOrigen) || 'sin fecha'} (${p.motivo || 'sin motivo'}) sin orden COMPLETED en BankService FX${o ? ` (está ${o.status})` : ''}.` });
    }
    return { ...p, fecha: ok ? o.fecha : p.fechaOrigen, lado: ladoP, conOperacion: ok };
  });

  // 25034 / 25035: operación de cambio de moneda. Por cada operación, un débito 25034 en
  // una moneda y un crédito 25035 en la otra, con el mismo comprobante, los dos en las
  // Cajas de Ahorro del cliente (sistcod 5); cada uno por el importe de la orden en su
  // moneda (pesos / USD de BankService). La orden se busca por comprobante y, si no está,
  // por ticket; sin orden es diferencia.
  const [defDeb, defCre] = [extrasDef.movs.find((m) => m.tipo === 'debito'), extrasDef.movs.find((m) => m.tipo === 'credito')];
  const extras = movsExtra.map((m) => {
    const def = codExtra.get(m.movcod);
    const { o, por } = ordenDeExtra(m.comprobante);
    return {
      ...m,
      lado: extrasDef.lado,
      tipoMov: def.tipo,
      moneda: monedaDe(m.moncod),
      fechaFiltro: m.fecha,
      conOperacion: !!o,
      encontradoPor: por,
      ordenId: o ? o.id : '',
      manual: !proceso.has(String(m.usuario)),
      clase: '',
    };
  });
  const extrasPorComp = new Map();
  for (const x of extras) {
    if (!extrasPorComp.has(x.comprobante)) extrasPorComp.set(x.comprobante, []);
    extrasPorComp.get(x.comprobante).push(x);
  }
  for (const [comprobante, lista] of extrasPorComp) {
    const { o } = ordenDeExtra(comprobante);
    const x0 = lista[0];
    const base = { comprobante, lado: extrasDef.lado, titular: o ? o.nombre || '' : '', cuit: o ? o.cuit : '', cuenta: x0.cuecod, moneda: x0.moneda, fecha: x0.fecha, importe: x0.importe, usuario: x0.usuario, estadoBs: o ? o.status : '' };
    const debitos = lista.filter((x) => x.movcod === defDeb.cod);
    const creditos = lista.filter((x) => x.movcod === defCre.cod);
    const problemas = [];
    const desc = (xs) => xs.map((x) => `${x.movcod} ${dinero(x.moneda, x.importe)} (cuenta ${x.cuecod})`).join(', ');
    if (!o) {
      problemas.push([TIPOS.EXTRA_SIN_OPERACION, `El comprobante no figura en BankService FX ni como receiptNumber ni como ticketNumber. IBS tiene ${desc(lista)}.`]);
    }
    if (debitos.length === 0 || creditos.length === 0) {
      const falta = debitos.length === 0 ? `el débito ${defDeb.cod}` : `el crédito ${defCre.cod}`;
      problemas.push([TIPOS.EXTRA_FALTA, `Falta ${falta}: IBS tiene ${desc(lista)}.`]);
    } else if (debitos.length > 1 || creditos.length > 1) {
      problemas.push([TIPOS.EXTRA_DUPLICADO, `IBS tiene ${debitos.length} débito(s) ${defDeb.cod} y ${creditos.length} crédito(s) ${defCre.cod}: ${desc(lista)}.`]);
    } else if (debitos[0].moneda === creditos[0].moneda) {
      problemas.push([TIPOS.EXTRA_MONEDA, `Es un cambio de moneda y el débito ${defDeb.cod} (${dinero(debitos[0].moneda, debitos[0].importe)}) y el crédito ${defCre.cod} (${dinero(creditos[0].moneda, creditos[0].importe)}) están en la misma moneda.`]);
    } else if (o) {
      const esperado = (mon) => (mon === 'USD' ? o.usd : o.ars);
      const mal = [debitos[0], creditos[0]].filter((x) => x.importe !== esperado(x.moneda));
      if (mal.length) {
        problemas.push([TIPOS.EXTRA_IMPORTE, mal.map((x) => `${x.movcod} por ${dinero(x.moneda, x.importe)} y la orden es de ${dinero(x.moneda, esperado(x.moneda))}`).join('; ') + '.']);
      }
    }
    const fuera = lista.filter((x) => String(x.sistcod) !== '5');
    if (fuera.length > 0) {
      problemas.push([TIPOS.EXTRA_CUENTA, `Tienen que ir en la Caja de Ahorro del cliente (sistcod 5) y IBS tiene ${fuera.map((x) => `${x.movcod} en la cuenta ${x.cuecod} (sistcod ${x.sistcod || '?'})`).join(', ')}.`]);
    }
    for (const [tipo, detalle] of problemas) exc(tipo, { ...base, detalle });
    for (const x of lista) x.clase = problemas.length ? 'diferencia' : 'ok';
  }

  return { corte: { ultimoDiaIbs, mayorComprobante }, movimientos: movs, extras, pendientes: pendientesOut, ordenes: clasificadas, excepciones };
}

module.exports = { conciliar, TIPOS, ROJAS, AMARILLAS };
