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
  EXTRA_MONEDA: 'Moneda de 25034/25035 distinta a la orden',
  EXTRA_DUPLICADO: 'Más de un 25034 o 25035',
  EXTRA_CUENTA: '25034/25035 fuera de la Caja de Ahorro',
  EXTRA_DOBLE: 'Orden con movimientos de compra/venta y 25034/25035',
  FONDEO_BANK_CON_MOV: 'Orden BANK con movimientos 25001-25012',
  MANUAL: 'Movimiento manual',
};
// Rojas (diferencias) y amarillas (pendientes / a revisar); el resto es informativo.
const ROJAS = [TIPOS.EXTRA_SIN_OPERACION, TIPOS.EXTRA_FALTA, TIPOS.EXTRA_IMPORTE, TIPOS.EXTRA_MONEDA, TIPOS.EXTRA_DUPLICADO, TIPOS.EXTRA_CUENTA, TIPOS.EXTRA_DOBLE, TIPOS.FONDEO_BANK_CON_MOV, TIPOS.FALTAN, TIPOS.DUPLICADO, TIPOS.IMPORTE, TIPOS.CUENTA, TIPOS.SIN_REGISTRO, TIPOS.OTRO_LADO, TIPOS.FAILED_CON_MOV, TIPOS.REVISION_CON_MOV, TIPOS.SIN_OPERACION, TIPOS.PEND_SIN_OPERACION];
const AMARILLAS = [TIPOS.PENDIENTE, TIPOS.PENDIENTE_CON_SALDO, TIPOS.PENDIENTE_SIN_SALDO, TIPOS.POR_CONTABILIZAR, TIPOS.REVISION];

const pesos = (c) => (c / 100).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dinero = (moneda, c) => `${moneda === 'USD' ? 'US$' : '$'} ${pesos(c)}`;
// Día hábil anterior / siguiente de una fecha aaaa-mm-dd (sin sábados, domingos ni
// feriados).
function diaHabil(iso, paso, feriados = new Set()) {
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return '';
  for (let i = 0; i < 30; i++) {
    d.setUTCDate(d.getUTCDate() + paso);
    const f = d.toISOString().slice(0, 10);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6 && !feriados.has(f)) return f;
  }
  return d.toISOString().slice(0, 10);
}
const diaHabilAnterior = (iso, feriados) => diaHabil(iso, -1, feriados);
const diaHabilSiguiente = (iso, feriados) => diaHabil(iso, 1, feriados);
const dmy = (iso) => String(iso || '').slice(0, 10).split('-').reverse().join('/');

function conciliar({ movimientos: todosMovs, pendientes, ordenes, config, feriados = new Set() }) {
  // Los 25034/25035 (config.movsExtra) se concilian aparte, por side (config.extras):
  // las órdenes COMPLETED sin ningún movimiento de compra/venta (25001-25012) ni débito
  // pendiente de esos movimientos se buscan en los 25034/25035 (ver más abajo).
  const mx = config.movsExtra || null;
  const codExtra = new Set(mx ? [mx.debito.cod, mx.credito.cod] : []);
  const extraDeSide = new Map((config.extras || []).map((e) => [e.side, e]));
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
  // Contraparte del movimiento (config: "contraparte" de cada mov): el cliente de la orden
  // del comprobante o Cocos. Vacía para los movimientos que no la tienen definida.
  const contraparteDe = (movcod, comprobante) => {
    const t = defMov.has(movcod) ? defMov.get(movcod).contraparte : '';
    if (t === 'cliente') {
      const o = ops.get(String(comprobante || ''));
      return o ? { contraparteNombre: o.nombre || '', contraparteCuit: o.cuit || '' } : { contraparteNombre: '', contraparteCuit: '' };
    }
    const c = t ? (config.contrapartes || {})[t] : null;
    return c ? { contraparteNombre: c.nombre, contraparteCuit: c.cuit } : { contraparteNombre: '', contraparteCuit: '' };
  };
  const exc = (tipo, datos) => {
    const e = { tipo, comprobante: '', lado: '', titular: '', movcod: '', cuit: '', cuenta: '', moneda: '', fecha: '', importe: null, usuario: '', estadoBs: '', detalle: '', ...datos };
    excepciones.push({ ...e, ...contraparteDe(e.movcod, e.comprobante) });
  };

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
    // Sección según quién fondea la orden (fundedBy de BankService): TENANT se concilia
    // contra 25001-25012 (acá abajo) y BANK contra 25034/25035 (más abajo). Las órdenes
    // cargadas sin fundedBy (archivos viejos): las que no tienen ningún movimiento de
    // compra/venta ni pendiente van a 25034/25035.
    const fondeo = String(o.fundedBy || '').toUpperCase();
    const vaAExtra = fondeo === 'BANK' || (fondeo !== 'TENANT' && propios.length === 0 && !pends.some((p) => defMov.has(p.movcod)));
    if (mx && extraDeSide.has(o.side) && vaAExtra) {
      r.clase = 'extra';
      if (fondeo === 'BANK' && propios.length > 0) {
        r.movsDeOtraSeccion = true;
        exc(TIPOS.FONDEO_BANK_CON_MOV, { ...base, lado: o.side, movcod: propios.map((m) => m.movcod).join(', '), usuario: propios[0].usuario, detalle: `La orden está fondeada por el banco (fundedBy BANK, se concilia contra 25034/25035) e IBS tiene movimientos de compra/venta: ${propios.map((m) => `${m.movcod} ${dinero(m.monedaEsperada, m.importe)} (cuenta ${m.cuecod})`).join(', ')}.` });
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

  // Movimientos 25001-25012 de órdenes que se concilian contra 25034/25035 (BANK): no
  // suman en los indicadores de compra/venta (tienen su excepción) y se cuentan aparte.
  const porIdClase = new Map(clasificadas.map((r) => [r.id, r.clase]));
  for (const m of movs) {
    const o = ops.get(m.comprobante);
    if (o && porIdClase.get(o.id) === 'extra') {
      m.completada = false;
      m.deOrdenBank = true;
    }
  }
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
  // Side que indica la moneda de un 25034/25035: débito en pesos o crédito en dólares es
  // un BUY del cliente (venta del banco); débito en dólares o crédito en pesos, un SELL
  // (compra del banco).
  const sideDeMov = (movcod, moneda) => ((movcod === (mx || {}).debito.cod) === (moneda === 'ARS') ? 'BUY' : 'SELL');
  const sideDeMovs = (lista) => {
    const sides = new Set(lista.map((x) => sideDeMov(x.movcod, x.moneda)));
    return sides.size === 1 ? [...sides][0] : '';
  };
  const claseDe = new Map(clasificadas.map((r) => [r.id, r.clase]));
  // Orden de un comprobante de 25034/25035: por comprobante (receiptNumber) o por ticket
  // (ticketNumber). Si los dos números corresponden a órdenes distintas se elige la que
  // se concilia en esta sección (COMPLETED sin 25001-25012) y cuyo side coincide con las
  // monedas de los movimientos; así un número de ticket que coincide con el comprobante
  // de otra orden no se cruza con la equivocada.
  //
  // Ventana de fechas (solo 25034/25035): la orden de BankService tiene que ser del día
  // del movimiento, de días posteriores o del día hábil anterior (fecha de la orden >=
  // día hábil anterior al movimiento). Una orden más vieja con el mismo número no se cruza.
  const elegirOrden = (comprobante, side, fechaMov, lista = []) => {
    let cands = [];
    if (ops.has(comprobante)) cands.push({ o: ops.get(comprobante), por: 'comprobante' });
    if (opsTicket.has(comprobante) && !cands.some((c) => c.o.id === opsTicket.get(comprobante).id)) cands.push({ o: opsTicket.get(comprobante), por: 'ticket' });
    if (fechaMov) {
      const desde = diaHabilAnterior(fechaMov, feriados);
      const enVentana = cands.filter((c) => !c.o.fecha || c.o.fecha >= desde);
      if (cands.length > 0 && enVentana.length === 0) return { o: null, por: '', fueraDeVentana: cands[0].o };
      cands = enVentana;
    }
    if (cands.length === 0) return { o: null, por: '' };
    // Se prefiere la orden con el mismo importe que algún movimiento (en su moneda), después
    // la que se concilia en esta sección y después la del side que indican las monedas.
    const mismoImporte = (o) => lista.some((x) => x.importe != null && x.importe === (x.moneda === 'USD' ? o.usd : o.ars));
    const puntos = (c) => (mismoImporte(c.o) ? 4 : 0) + (claseDe.get(c.o.id) === 'extra' ? 2 : 0) + (side && c.o.side === side ? 1 : 0);
    return cands.reduce((mejor, c) => (puntos(c) > puntos(mejor) ? c : mejor));
  };
  // Sección 25034/25035 de un movimiento: siempre la que indican su moneda y su tipo
  // (débito en dólares o crédito en pesos: compra del banco; débito en pesos o crédito
  // en dólares: venta del banco), tenga o no orden y sea cual sea el side de la orden.
  const ladoExtraDe = (o, movcod, moneda) => (extraDeSide.get(sideDeMov(movcod, moneda)) || {}).lado || '';
  // Movimientos y pendientes 25034/25035 por comprobante, con su moneda: el side que
  // indican elige la orden.
  const extraPorComp = new Map();
  for (const m of [...movsExtra, ...pendientes.filter((p) => codExtra.has(p.movcod))]) {
    if (!extraPorComp.has(m.comprobante)) extraPorComp.set(m.comprobante, []);
    extraPorComp.get(m.comprobante).push({ movcod: m.movcod, moneda: monedaDe(m.moncod), fecha: m.fecha || m.fechaOrigen || '', importe: m.importe });
  }
  // La fecha que cuenta para la ventana es la del primer movimiento del comprobante.
  const primeraFecha = (lista) => lista.map((x) => x.fecha).filter(Boolean).sort()[0] || '';
  const ordenDeComp = new Map([...extraPorComp].map(([c, lista]) => [c, elegirOrden(c, sideDeMovs(lista), primeraFecha(lista), lista)]));
  // Débitos pendientes sin orden COMPLETED.
  const pendientesOut = pendientes.map((p) => {
    const esExtra = codExtra.has(p.movcod);
    const o = esExtra ? ordenDeComp.get(p.comprobante).o : ops.get(p.comprobante);
    const ok = !!(o && o.status === 'COMPLETED');
    const ladoP = esExtra ? ladoExtraDe(o, p.movcod, monedaDe(p.moncod)) : (ladoDeMov.get(p.movcod) || {}).lado || '';
    if (!ok) {
      exc(TIPOS.PEND_SIN_OPERACION, { comprobante: p.comprobante, lado: ladoP, cuit: o ? o.cuit : '', cuenta: p.cuecod, moneda: esExtra ? monedaDe(p.moncod) : (defMov.get(p.movcod) || {}).moneda || '', fecha: o ? o.fecha : p.fechaOrigen, importe: p.importe, estadoBs: o ? o.status : '', detalle: `Débito pendiente ${p.movcod} del ${dmy(p.fechaOrigen) || 'sin fecha'} (${p.motivo || 'sin motivo'}) sin orden COMPLETED en BankService FX${o ? ` (está ${o.status})` : ''}.` });
    }
    return { ...p, fecha: ok ? o.fecha : p.fechaOrigen, lado: ladoP, conOperacion: ok };
  });

  // 25034 / 25035: cambio de moneda. Por cada orden COMPLETED asignada a esta sección
  // (sin movimientos de compra/venta), un débito 25034 en la moneda que entrega el
  // cliente y un crédito 25035 en la que recibe (compra del banco = SELL del cliente:
  // débito en dólares, crédito en pesos; venta del banco = BUY: al revés), en las Cajas de Ahorro del cliente (sistcod 5), cada uno
  // por el importe de la orden en su moneda. La orden se busca por comprobante y, si no
  // está, por ticket.
  const extras = movsExtra.map((m) => {
    const { o, por } = ordenDeComp.get(m.comprobante);
    const moneda = monedaDe(m.moncod);
    return {
      ...m,
      lado: ladoExtraDe(o, m.movcod, moneda),
      tipoMov: m.movcod === mx.debito.cod ? 'debito' : 'credito',
      moneda,
      fechaFiltro: o && o.fecha ? o.fecha : m.fecha,
      conOperacion: !!o,
      encontradoPor: por,
      ordenId: o ? o.id : '',
      manual: !proceso.has(String(m.usuario)),
      clase: '',
    };
  });
  const extrasPorOrden = new Map();
  const extrasSinOrden = new Map();
  for (const x of extras) {
    const mapa = x.ordenId ? extrasPorOrden : extrasSinOrden;
    const k = x.ordenId || x.comprobante;
    if (!mapa.has(k)) mapa.set(k, []);
    mapa.get(k).push(x);
  }
  const pendExtraPorOrden = new Map();
  for (const p of pendientes) {
    if (!codExtra.has(p.movcod)) continue;
    const { o } = ordenDeComp.get(p.comprobante);
    if (!o) continue;
    if (!pendExtraPorOrden.has(o.id)) pendExtraPorOrden.set(o.id, []);
    pendExtraPorOrden.get(o.id).push(p);
  }
  const desc = (xs) => xs.map((x) => `${x.movcod} ${dinero(x.moneda, x.importe)} (cuenta ${x.cuecod})`).join(', ');
  const porId = new Map(clasificadas.map((r) => [r.id, r]));
  for (const r of clasificadas) {
    if (r.clase !== 'extra') continue;
    const def = extraDeSide.get(r.side);
    const lista = extrasPorOrden.get(r.id) || [];
    const pends = pendExtraPorOrden.get(r.id) || [];
    const esperado = (mon) => (mon === 'USD' ? r.usd : r.ars);
    const base = { comprobante: r.comprobante || r.id, lado: def.lado, titular: r.nombre || '', cuit: r.cuit, fecha: r.fecha, estadoBs: r.status };
    const patas = [
      { cod: mx.debito.cod, nombre: mx.debito.nombre, moneda: def.monedaDebito },
      { cod: mx.credito.cod, nombre: mx.credito.nombre, moneda: def.monedaCredito },
    ];
    const nombrePata = (pata) => `${pata.nombre} ${pata.moneda === 'USD' ? 'USD' : 'pesos'}`;
    if (lista.length === 0 && pends.length === 0) {
      if ((Number(r.comprobante) || 0) < mayorComprobante || (ultimoDiaIbs && r.fecha < ultimoDiaIbs)) {
        r.extraEstado = 'sinRegistro';
        r.extraPatas = Object.fromEntries(patas.map((pata) => [pata.cod, 'sinRegistro']));
        for (const pata of patas) {
          exc(TIPOS.SIN_REGISTRO, { ...base, movcod: pata.cod, moneda: pata.moneda, importe: esperado(pata.moneda), detalle: `Falta el ${pata.cod} (${nombrePata(pata)}) por ${dinero(pata.moneda, esperado(pata.moneda))}. IBS no tiene ningún movimiento de la orden (ni 25001-25012 ni 25034/25035) ni débitos pendientes.` });
        }
      } else {
        r.extraEstado = 'porContabilizar';
        r.extraPatas = Object.fromEntries(patas.map((pata) => [pata.cod, 'porContabilizar']));
        exc(TIPOS.POR_CONTABILIZAR, { ...base, detalle: `Faltan sus movimientos 25034/25035 en IBS: el comprobante es posterior al mayor de IBS (${mayorComprobante}), todavía puede contabilizarse.` });
      }
      continue;
    }
    let diferencias = 0;
    let pendiente = false;
    // Estado de cada pata (25034 / 25035): ok, pendiente, falta o diferencia.
    r.extraPatas = {};
    const cuentaDe = (pata) => (lista.find((x) => x.moneda === pata.moneda) || pends.find((p) => monedaDe(p.moncod) === pata.moneda) || {}).cuecod || '';
    for (const pata of patas) {
      const mvs = lista.filter((x) => x.movcod === pata.cod);
      const d0 = diferencias;
      if (mvs.length === 0) {
        const pend = pends.find((p) => p.movcod === pata.cod);
        r.extraPatas[pata.cod] = pend ? 'pendiente' : 'falta';
        if (pend) {
          pendiente = true;
          const tipoPend = pend.saldo ? (pend.saldo.conSaldo ? TIPOS.PENDIENTE_CON_SALDO : TIPOS.PENDIENTE_SIN_SALDO) : TIPOS.PENDIENTE;
          exc(tipoPend, { ...base, movcod: pata.cod, cuenta: pend.cuecod, moneda: pata.moneda, importe: pend.importe, detalle: `Falta el ${pata.cod} (${nombrePata(pata)}) en IBS: está en débitos pendientes desde el ${dmy(pend.fechaOrigen) || 'sin fecha'} por ${dinero(pata.moneda, pend.importe)} (${pend.motivo || 'sin motivo'}).${pend.saldo ? ` ${pend.saldo.texto}` : ''}` });
        } else {
          diferencias++;
          exc(TIPOS.EXTRA_FALTA, { ...base, movcod: pata.cod, cuenta: cuentaDe(pata), moneda: pata.moneda, importe: esperado(pata.moneda), detalle: `Falta el ${pata.cod} (${nombrePata(pata)}) por ${dinero(pata.moneda, esperado(pata.moneda))}. IBS tiene ${desc(lista) || 'ninguno'}.` });
        }
        continue;
      }
      if (mvs.length > 1) {
        diferencias++;
        exc(TIPOS.EXTRA_DUPLICADO, { ...base, movcod: pata.cod, cuenta: mvs[0].cuecod, moneda: mvs[0].moneda, importe: mvs.reduce((t, x) => t + x.importe, 0), usuario: mvs[0].usuario, detalle: `${mvs.length} movimientos ${pata.cod}: ${desc(mvs)}.` });
      }
      for (const x of mvs) {
        const b = { ...base, movcod: x.movcod, cuenta: x.cuecod, moneda: x.moneda, importe: x.importe, usuario: x.usuario };
        if (x.moneda !== pata.moneda) {
          diferencias++;
          exc(TIPOS.EXTRA_MONEDA, { ...b, detalle: `En ${def.titulo} el ${pata.cod} va en ${pata.moneda === 'USD' ? 'dólares' : 'pesos'} y IBS lo tiene en ${x.moneda === 'USD' ? 'dólares' : 'pesos'} (${dinero(x.moneda, x.importe)}).` });
        } else if (x.importe !== esperado(pata.moneda)) {
          diferencias++;
          exc(TIPOS.EXTRA_IMPORTE, { ...b, detalle: `${pata.cod} por ${dinero(x.moneda, x.importe)} y la orden es de ${dinero(pata.moneda, esperado(pata.moneda))}.` });
        }
        if (String(x.sistcod) !== '5') {
          diferencias++;
          exc(TIPOS.EXTRA_CUENTA, { ...b, detalle: `El ${pata.cod} tiene que ir en la Caja de Ahorro del cliente (sistcod 5) y está en la cuenta ${x.cuecod} (sistcod ${x.sistcod || '?'}).` });
        }
      }
      r.extraPatas[pata.cod] = diferencias > d0 ? 'diferencia' : 'ok';
      for (const x of mvs) {
        x.clase = r.extraPatas[pata.cod];
        // Cruza por comprobante (o ticket) con una orden de esta sección y está en su moneda.
        x.enSeccion = x.lado === def.lado;
      }
    }
    r.extraEstado = diferencias ? 'diferencia' : pendiente ? 'pendiente' : 'ok';
  }
  // 25034/25035 de órdenes que no se concilian acá (con movimientos de compra/venta o
  // no COMPLETED) y sin orden en BankService.
  for (const [id, lista] of extrasPorOrden) {
    const r = porId.get(id);
    if (!r || r.clase === 'extra') continue;
    const x0 = lista[0];
    const base = { comprobante: x0.comprobante, lado: x0.lado, titular: r.nombre || '', cuit: r.cuit, cuenta: x0.cuecod, moneda: x0.moneda, fecha: x0.fechaFiltro, importe: x0.importe, usuario: x0.usuario, estadoBs: r.status };
    if (r.status !== 'COMPLETED') exc(r.status === 'FAILED' ? TIPOS.FAILED_CON_MOV : TIPOS.REVISION_CON_MOV, { ...base, detalle: `El número coincide con la orden ${r.id} de BankService (por ${x0.encontradoPor === 'ticket' ? 'ticketNumber' : 'receiptNumber'}), que está ${r.status}, e IBS tiene ${desc(lista)}.` });
    else exc(TIPOS.EXTRA_DOBLE, { ...base, detalle: `El número coincide con la orden ${r.id} de BankService (${r.side}, por ${x0.encontradoPor === 'ticket' ? 'ticketNumber' : 'receiptNumber'}), ${String(r.fundedBy || '').toUpperCase() === 'TENANT' ? 'fondeada por el tenant (fundedBy TENANT: se concilia contra 25001-25012)' : 'que ya tiene sus movimientos 25001-25012'}, y además IBS tiene ${desc(lista)}.` });
    for (const x of lista) x.clase = 'diferencia';
  }
  for (const [comprobante, lista] of extrasSinOrden) {
    const x0 = lista[0];
    const fuera = (ordenDeComp.get(comprobante) || {}).fueraDeVentana;
    const motivo = fuera
      ? `El número coincide con la orden ${fuera.id} de BankService del ${dmy(fuera.fecha)}, que es anterior al día hábil anterior al movimiento (se buscan órdenes del día del movimiento, posteriores o del día hábil anterior): no se cruza.`
      : 'El comprobante no figura en BankService FX ni como receiptNumber ni como ticketNumber.';
    exc(TIPOS.EXTRA_SIN_OPERACION, { comprobante, lado: x0.lado, cuenta: x0.cuecod, moneda: x0.moneda, fecha: x0.fecha, importe: x0.importe, usuario: x0.usuario, detalle: `${motivo} IBS tiene ${desc(lista)}.` });
    for (const x of lista) x.clase = 'diferencia';
  }

  return { corte: { ultimoDiaIbs, mayorComprobante }, movimientos: movs, extras, pendientes: pendientesOut, ordenes: clasificadas, excepciones };
}

module.exports = { conciliar, TIPOS, ROJAS, AMARILLAS, diaHabilAnterior, diaHabilSiguiente };
