'use strict';

// Dashboard "Conciliación Transferencias CA -> CC". Los datos vienen ya
// clasificados de /api/transf-ca-cc/datos (IBS + pendientes + BankService de la
// base); acá solo se filtra, se suma (TransfCaCcCalculo) y se dibuja. Todo texto que
// viene de los datos pasa por escapeHtml (app.js).
(function () {
  const C = window.TransfCaCcCalculo;
  const $ = (id) => document.getElementById(id);
  const estado = { datos: null, dia: '', orden: { campo: 'fecha', asc: true }, historia: null, historiaClave: '', feriados: new Set(), marcadas: new Set() };

  // Ajustes (solo admin): se marcan las excepciones a ajustar y "Descargar para ajuste"
  // baja un archivo con una fila por movimiento que falta, en el formato que levanta el
  // flow "Ajuste de conciliación Loop - File": "Falta el crédito 25031/25033" es el
  // crédito en la Cuenta Corriente de su moneda y "APPROVED sin registro en IBS" es el
  // débito 25030/25032 en la Caja de Ahorro del cliente más el crédito.
  const AJUSTABLES = ['Falta el crédito 25031', 'Falta el crédito 25033', 'APPROVED sin registro en IBS'];
  const sinPar = (tipo) => String(tipo || '').replace(/\s*\(\d{5}-\d{5}\)\s*$/, '').trim();
  const parDe = (tipo) => {
    const m = /\((\d{5})-(\d{5})\)\s*$/.exec(String(tipo || ''));
    return m ? { deb: m[1], cre: m[2] } : { deb: '25030', cre: '25031' };
  };
  const puedeAjustar = () => !!(typeof state !== 'undefined' && state.currentUser && state.currentUser.role === 'admin');
  // Las transferencias CC -> CA (de una Cuenta Corriente a la Caja de Ahorro del cliente)
  // todavía no se ajustan desde acá: el ajuste espera el débito en la Caja de Ahorro.
  const esAjustable = (e) => AJUSTABLES.includes(sinPar(e.tipo)) && e.sentido !== 'CC_CA';
  const claveExc = (e) => [e.tipo, e.comprobante, e.moneda, e.cuenta, e.fecha].join('|');
  const COLUMNAS_EXC = [['tipo', 'Tipo'], ['comprobante', 'Comprobante', 'num'], ['cuenta', 'Cuenta', 'num'], ['titular', 'Titular'], ['cuit', 'CUIT'],
    ['contraparteNombre', 'Descripción Contraparte'], ['contraparteCuit', 'CUIT Contraparte'], ['moneda', 'Moneda'],
    ['fecha', 'Fecha'], ['importe', 'Importe', 'num'], ['usuario', 'Usuario'], ['estadoBs', 'Estado BankService'], ['detalle', 'Detalle']];

  // --- Formato (es-AR) ----------------------------------------------------------
  const fmtNum = (n) => Number(n || 0).toLocaleString('es-AR');
  const fmtImporte = (c) => (Number(c || 0) / 100).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const simbolo = (moncod) => (String(moncod) === '2' || moncod === 'USD' ? 'US$' : '$');
  const dinero = (moncod, c) => `${simbolo(moncod)} ${fmtImporte(c)}`;
  const dmy = (iso) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
    return m ? `${m[3]}/${m[2]}/${m[1]}` : '';
  };
  const dm = (iso) => dmy(iso).slice(0, 5);
  const sumarDias = (iso, n) => {
    const d = new Date(`${iso}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  };
  const esc = (v) => escapeHtml(v == null ? '' : String(v));

  const tile = (titulo, valor, detalle, clase, tooltip) =>
    `<div class="tcc-tile ${clase || ''}"${tooltip ? ` title="${esc(tooltip)}"` : ''}><div class="t">${esc(titulo)}</div><div class="v">${valor}</div>${detalle ? `<div class="d">${detalle}</div>` : ''}</div>`;
  const porMoneda = (o) => `Pesos ${fmtNum(o[0])} · USD ${fmtNum(o[2])}`;

  // --- Carga de BankService -------------------------------------------------------
  async function cargarCsv() {
    const files = $('tccArchivos').files;
    if (!files || files.length === 0) {
      alert('Elegí al menos un CSV de BankService.');
      return;
    }
    const btn = $('tccCargarBtn');
    btn.disabled = true;
    $('tccEstado').textContent = 'Cargando BankService...';
    try {
      const archivos = [];
      for (const f of files) archivos.push({ nombre: f.name, contenido: await readFileAsText(f) });
      const res = await apiFetch('/api/transf-ca-cc/bankservice', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ archivos }) });
      const data = await res.json();
      if (!res.ok) {
        $('tccEstado').textContent = data.error || 'No se pudo cargar.';
        return;
      }
      $('tccArchivos').value = '';
      $('tccCargaResultado').innerHTML = data.resultados.map((r) => {
        if (r.error) return `<p class="tcc-aviso">${esc(r.nombre)}: ${esc(r.error)}</p>`;
        if (r.yaCargado) {
          // Las filas que siguen rechazadas (con su motivo), para ver por qué no entran.
          const rech = (r.rechazos || []).map((x) => `Fila ${x.fila}${x.comprobante ? ` (comprobante ${esc(x.comprobante)})` : ''}: rechazada, ${esc(x.motivo)}`);
          return `<p class="tcc-aviso">${esc(r.nombre)}: archivo ya cargado (${esc(r.cargaPrevia.nombre)}, ${esc(r.cargaPrevia.cargado_en)}). No se procesó de nuevo${r.datosCompletados ? `; se completaron el titular, el destinatario y sus CUIT de ${fmtNum(r.datosCompletados)} operación(es)` : ''}${r.agregadas ? `; se agregaron ${fmtNum(r.agregadas)} operación(es) que no estaban en la base` : ''}${rech.length ? `; ${fmtNum(rech.length)} fila(s) siguen rechazadas` : ''}.</p>` +
            (rech.length ? `<details><summary>Ver ${rech.length} fila(s) rechazadas</summary><div class="tcc-suave">${rech.slice(0, 500).join('<br>')}</div></details>` : '');
        }
        const problemas = [...r.rechazos.map((x) => `Fila ${x.fila}${x.comprobante ? ` (comprobante ${esc(x.comprobante)})` : ''}: rechazada, ${esc(x.motivo)}`), ...r.conflictos.map((x) => `Fila ${x.fila} (comprobante ${esc(x.comprobante)}): conflicto, ${esc(x.motivo)}`)];
        return `<p>${esc(r.nombre)}: ${fmtNum(r.leidas)} leídas, ${fmtNum(r.insertadas)} insertadas, ${fmtNum(r.actualizadas)} actualizadas, ${fmtNum(r.sinCambios)} sin cambios, ${fmtNum(r.rechazadas)} rechazadas, ${fmtNum(r.conflictos.length)} conflictos.</p>` +
          (problemas.length ? `<details><summary>Ver ${problemas.length} fila(s) con problemas</summary><div class="tcc-suave">${problemas.slice(0, 500).join('<br>')}</div></details>` : '');
      }).join('');
      $('tccEstado').textContent = 'Carga terminada.';
      await cargarUltimaCarga();
    } catch (err) {
      $('tccEstado').textContent = 'Error: ' + err.message;
    } finally {
      btn.disabled = false;
    }
  }

  // "Última carga de BankService" (el historial de cargas no se muestra).
  async function cargarUltimaCarga() {
    try {
      const res = await apiFetch('/api/transf-ca-cc/cargas');
      const data = await res.json();
      if (!res.ok) {
        $('tccUltimaCarga').textContent = data.error || 'No se pudo leer la última carga de BankService.';
        return;
      }
      pintarUltimaCarga(data.ultimaCarga);
      estado.feriados = new Set(data.feriados || []);
      if (ajustarFechas()) pintarPeriodo();
    } catch (err) {
      $('tccUltimaCarga').textContent = 'Error leyendo la última carga de BankService: ' + err.message;
    }
  }

  function pintarUltimaCarga(u) {
    $('tccUltimaCarga').textContent = u
      ? `Última carga de BankService: ${u.nombre} · ${dmy(u.cargado_en)} ${String(u.cargado_en).slice(11, 19)} · corte (mayor Ejecutada): ${u.corte ? `${dmy(u.corte)} ${String(u.corte).slice(11, 19)}` : '—'}`
      : 'Última carga de BankService: todavía no se cargó ningún archivo.';
  }

  // --- Datos ----------------------------------------------------------------------
  async function actualizar() {
    // Se concilia un solo día: los movimientos de IBS de esa fecha y las operaciones de
    // BankService de ese día hábil (más la búsqueda de débitos imputados después).
    corregirFecha('tccFecha', true);
    const fecha = $('tccFecha').value;
    if (!fecha) {
      alert('Elegí la fecha a conciliar.');
      return;
    }
    const btn = $('tccActualizarBtn');
    btn.disabled = true;
    $('tccEstado').textContent = `Consultando IBS y conciliando el ${dmy(fecha)}...`;
    try {
      const res = await apiFetch(`/api/transf-ca-cc/datos?desde=${encodeURIComponent(fecha)}&hasta=${encodeURIComponent(sumarDias(fecha, 1))}`);
      const data = await res.json();
      if (!res.ok) {
        $('tccEstado').textContent = data.error || 'No se pudieron obtener los datos.';
        return;
      }
      estado.datos = data;
      estado.marcadas = new Set();
      estado.dia = fecha;
      prepararFiltros();
      pintarUltimaCarga(data.ultimaCarga);
      $('tccAvisos').innerHTML = (data.avisos || []).map((a) => `<div class="tcc-aviso">${esc(a)}</div>`).join('');
      $('tccContenido').style.display = '';
      $('tccContenidoExc').style.display = '';
      // El período del gráfico tiene que incluir el día conciliado.
      if (!$('tccPerDesde').value || $('tccPerDesde').value > fecha) $('tccPerDesde').value = fecha;
      if (!$('tccPerHasta').value || $('tccPerHasta').value < fecha) $('tccPerHasta').value = fecha;
      estado.historiaClave = ''; // la conciliación acaba de guardar días nuevos
      $('tccEstado').textContent = `Datos al ${dmy(data.generado)} ${String(data.generado).slice(11, 19)}.`;
      pintar();
    } catch (err) {
      $('tccEstado').textContent = 'Error: ' + err.message;
    } finally {
      btn.disabled = false;
    }
  }

  // El filtro de tipo se arma con las excepciones del día conciliado (con su cantidad),
  // así no ofrece tipos que ese día no tiene. Si el tipo elegido sigue existiendo, queda.
  function prepararFiltros() {
    const sel = $('tccExcTipo');
    const elegido = sel.value;
    const cuenta = new Map();
    for (const e of excepcionesDelDia()) cuenta.set(e.tipo, (cuenta.get(e.tipo) || 0) + 1);
    const tipos = [...cuenta.keys()].sort((a, b) => a.localeCompare(b, 'es'));
    sel.innerHTML = `<option value="">Todos (${fmtNum([...cuenta.values()].reduce((s, n) => s + n, 0))})</option>` +
      tipos.map((t) => `<option value="${esc(t)}">${esc(t)} (${fmtNum(cuenta.get(t))})</option>`).join('');
    sel.value = cuenta.has(elegido) ? elegido : '';
  }

  // --- Pintado ----------------------------------------------------------------------
  // Los otros pares de movimientos de la conciliación (25032 / 25033), con la forma de
  // datos que espera TransfCaCcCalculo.
  function gruposExtra() {
    const d = estado.datos;
    return Object.values((d && d.grupos) || {}).map((r) => ({ clave: r.grupo.clave, titulo: r.grupo.titulo, etiqueta: r.grupo.etiqueta, datos: { ...r, rango: d.rango } }));
  }

  // Excepciones del día de todos los pares; las de 25032 / 25033 llevan el par en el tipo.
  function excepcionesDelDia() {
    const propias = C.indicadores(estado.datos, estado.dia).excepciones;
    const otras = gruposExtra().flatMap((g) => C.indicadores(g.datos, estado.dia).excepciones.map((e) => ({ ...e, tipo: `${e.tipo} (${g.etiqueta})` })));
    return [...propias, ...otras];
  }

  // Indicadores de un par de movimientos (débito / crédito) contra BankService.
  function htmlGrupo(ind, movDeb, movCre) {
    const { ibs, bs, total } = ind;
    const sinReg = total(bs.sinRegistro);
    const col = C.coloresTransferencias(ind);
    return `<div class="tcc-grilla">` +
      tile('Operaciones en BankService (APPROVED)', fmtNum(total(bs.aprobadas)), porMoneda(bs.aprobadas)) +
      tile(`Débitos ${movDeb}`, fmtNum(total(ibs.debitos)), porMoneda(ibs.debitos), col.debitos) +
      tile(`Créditos ${movCre}`, fmtNum(total(ibs.creditos)), porMoneda(ibs.creditos), col.creditos) +
      tile('Débitos pendientes', fmtNum(total(ibs.pendientes)), porMoneda(ibs.pendientes), col.pendientes) +
      `</div><div class="tcc-grilla" style="margin-top: 10px;">` +
      tile('Transferencias BankService en pesos', dinero('0', bs.importeAprobadas[0]), `${fmtNum(bs.aprobadas[0])} APPROVED`) +
      tile('Débitos en pesos', dinero('0', ibs.saldoDebitos[0]), '', col.saldoDebitos[0]) +
      tile(`Créditos ${movCre} en pesos`, dinero('0', ibs.saldoCreditos[0]), '', col.saldoCreditos[0]) +
      tile('Débitos pendientes en pesos', dinero('0', ibs.saldoPendientes[0]), '', col.saldoPendientes[0]) +
      `</div><div class="tcc-grilla" style="margin-top: 10px;">` +
      tile('Transferencias BankService en USD', dinero('2', bs.importeAprobadas[2]), `${fmtNum(bs.aprobadas[2])} APPROVED`) +
      tile('Débitos en USD', dinero('2', ibs.saldoDebitos[2]), '', col.saldoDebitos[2]) +
      tile(`Créditos ${movCre} en USD`, dinero('2', ibs.saldoCreditos[2]), '', col.saldoCreditos[2]) +
      tile('Débitos pendientes en USD', dinero('2', ibs.saldoPendientes[2]), '', col.saldoPendientes[2]) +
      `</div><div class="tcc-grilla" style="margin-top: 10px;">` +
      tile('Débitos manuales en pesos', fmtNum(ibs.manuales[0]), dinero('0', ibs.importeManuales[0])) +
      tile('Débitos manuales en USD', fmtNum(ibs.manuales[2]), dinero('2', ibs.importeManuales[2])) +
      `</div><div class="tcc-grilla" style="margin-top: 10px;">` +
      tile('APPROVED que no figuran en IBS ni en pendientes', fmtNum(sinReg), `${porMoneda(bs.sinRegistro)}${total(bs.porContabilizar) ? ` · ${fmtNum(total(bs.porContabilizar))} pendientes de contabilizar` : ''}`, sinReg === 0 ? 'ok' : 'err') +
      tile('Operaciones FAILED en BS que figuran en IBS', fmtNum(bs.failedEnIbs), `de ${fmtNum(bs.failed)} operaciones FAILED en BankService`, bs.failedEnIbs === 0 ? 'ok' : 'err') +
      tile('Operaciones PENDING_EXECUTION en BS que figuran en IBS', fmtNum(bs.sinEjecutarEnIbs), `de ${fmtNum(bs.sinEjecutar)} operaciones PENDING_EXECUTION en BankService${bs.failedEnIbs + bs.sinEjecutarEnIbs ? ` · FAILED + PENDING en IBS: ${dinero('0', bs.importeNoAprobadasEnIbs[0])} · ${dinero('2', bs.importeNoAprobadasEnIbs[2])}` : ''}`, bs.sinEjecutarEnIbs === 0 ? 'ok' : 'err') +
      `</div>` +
      (total(ibs.posteriores) ? `<p class="tcc-suave">Incluye ${fmtNum(total(ibs.posteriores))} movimiento(s) imputados en fechas posteriores al período (${porMoneda(ibs.posteriores)}), sumados en el día de su operación.</p>` : '');
  }
  function pintar() {
    const d = estado.datos;
    if (!d) return;
    const ind = C.indicadores(d, estado.dia);
    const { ibs, activar, bs, total } = ind;
    $('tccDiaTexto').textContent = `Conciliación del ${dmy(estado.dia)}: IBS por fecha del movimiento; BankService por fecha de la operación (día hábil). Mayor comprobante de IBS: ${fmtNum(d.corte.mayorComprobante)}.`;

    $('tccResumen').textContent = `${fmtNum(total(bs.pendientes))} operación(es) con débito pendiente (${fmtNum(total(bs.pendientesUltimoDia))} del último día y ${fmtNum(total(bs.pendientesAnteriores))} anteriores), ` +
      `${fmtNum(total(bs.sinRegistro))} sin registro en IBS y ${fmtNum(total(bs.porContabilizar))} pendientes de contabilizar. Importe pendiente: ${dinero('0', bs.importePendiente[0])} y ${dinero('2', bs.importePendiente[2])}.`;

    $('tccIbs').innerHTML = htmlGrupo(ind, '25030', '25031');
    // Otros pares de movimientos (25032 / 25033): misma sección, sus propias operaciones.
    const otros = gruposExtra().map((g) => ({ g, ind: C.indicadores(g.datos, estado.dia) }));
    $('tccGrupos').innerHTML = otros.map(({ g, ind: i2 }) => `<h3><span class="tcc-semaforo" data-sem-grupo="${esc(g.clave)}" role="img"></span>${esc(g.titulo)}</h3>` + htmlGrupo(i2, g.datos.config.movDebito, g.datos.config.movCredito)).join('');
    // Activar Cuentas suma los movimientos de 1 centavo sin operación de todos los pares.
    for (const { ind: i2 } of otros) {
      for (const campo of ['comprobantes', 'creditos', 'debitos']) for (const k of ['0', '2']) activar[campo][k] += i2.activar[campo][k];
      activar.sinOperacion += i2.activar.sinOperacion;
    }

    $('tccActivar').innerHTML = `<div class="tcc-grilla">` +
      tile('Transacciones de 1 centavo (comprobantes)', fmtNum(total(activar.comprobantes)), porMoneda(activar.comprobantes), total(activar.comprobantes) ? 'warn' : 'ok') +
      tile('Créditos de 1 centavo', fmtNum(total(activar.creditos)), porMoneda(activar.creditos), total(activar.creditos) ? 'warn' : 'ok') +
      tile('Débitos de 1 centavo', fmtNum(total(activar.debitos)), porMoneda(activar.debitos), total(activar.debitos) ? 'warn' : 'ok') +
      `</div><p class="tcc-suave">Movimientos de 1 centavo sin operación en BankService (no cuentan en Transferencias CA -> CC ni en Pago de Servicios). Los de 1 centavo que sí están en BankService se concilian con su par de movimientos.</p>`;

    const sem = C.semaforos(ind);
    const etiquetas = { verde: 'Verde: todo OK', amarillo: 'Amarillo: débitos pendientes o a revisar', rojo: 'Rojo: hay diferencias' };
    const ponerSemaforo = (el, s) => {
      el.className = `tcc-semaforo ${s.color}`;
      el.title = `${etiquetas[s.color]}\n${s.motivos.join('\n')}`;
      el.setAttribute('aria-label', `${etiquetas[s.color]}. ${s.motivos.join('. ')}`);
    };
    ponerSemaforo($('tccSemIbs'), sem.transferencias);
    // Activar Cuentas: amarillo si hay movimientos de 1 centavo sin operación en cualquier par.
    ponerSemaforo($('tccSemActivar'), activar.sinOperacion ? { color: 'amarillo', motivos: [`${activar.sinOperacion} movimiento(s) de 1 centavo sin operación en BankService (a revisar)`] } : { color: 'verde', motivos: ['Todo OK'] });
    for (const { g, ind: i2 } of otros) ponerSemaforo(document.querySelector(`[data-sem-grupo="${g.clave}"]`), C.semaforos(i2).transferencias);
    pintarPeriodo();
    pintarExcepciones(excepcionesDelDia());
  }

  // Gráfico y saldo de pendientes: historial de conciliaciones guardado (un registro
  // por día, lo último conciliado), para el período Desde - Hasta. No vuelve a IBS.
  async function pintarPeriodo() {
    const desde = $('tccPerDesde').value;
    const hasta = $('tccPerHasta').value;
    if (!desde || !hasta || desde > hasta) {
      $('tccPerAviso').textContent = desde && hasta ? 'Desde es posterior a Hasta.' : 'Elegí Desde y Hasta.';
      $('tccGrafico').innerHTML = '<p class="tcc-suave">Revisá el período.</p>';
      $('tccSaldo').innerHTML = '';
      return;
    }
    $('tccPerAviso').textContent = '';
    const clave = `${desde}|${hasta}`;
    if (estado.historiaClave !== clave) {
      try {
        const res = await apiFetch(`/api/transf-ca-cc/historia?desde=${encodeURIComponent(desde)}&hasta=${encodeURIComponent(hasta)}`);
        const data = await res.json();
        if (!res.ok) {
          $('tccPerAviso').textContent = data.error || 'No se pudo leer el historial de conciliaciones.';
          return;
        }
        estado.historia = data.dias;
        estado.historiaClave = clave;
      } catch (err) {
        $('tccPerAviso').textContent = 'Error leyendo el historial: ' + err.message;
        return;
      }
    }
    const dias = estado.historia || [];
    if (dias.length === 0) {
      $('tccGrafico').innerHTML = '<p class="tcc-suave">No hay días conciliados en el período.</p>';
      $('tccSaldo').innerHTML = '<p class="tcc-suave">No hay días conciliados en el período.</p>';
      return;
    }
    // "Sin registro" incluye los pendientes de contabilizar.
    const soloProblemas = $('tccSoloPendientes').checked;
    const diasGrafico = soloProblemas ? dias.filter((d) => d.pendientes > 0 || d.sinRegistro + d.porContabilizar > 0) : dias;
    if (diasGrafico.length === 0) $('tccGrafico').innerHTML = '<p class="tcc-suave">No hay días con débitos pendientes ni sin registro en el período.</p>';
    else pintarGrafico(diasGrafico.map((d) => ({ ...d, sinRegistro: d.sinRegistro + d.porContabilizar })));
    const conPend = dias.filter((d) => d.pendArs || d.pendUsd);
    if (conPend.length === 0) {
      $('tccSaldo').innerHTML = '<p class="tcc-suave">No hay débitos pendientes en el período.</p>';
      return;
    }
    const acum = { 0: 0, 2: 0 };
    $('tccSaldo').innerHTML = `<table><thead><tr><th>Fecha</th><th class="num">Operaciones en pesos</th><th class="num">Pesos</th><th class="num">Acumulado en pesos</th><th class="num">Operaciones en USD</th><th class="num">USD</th><th class="num">Acumulado en USD</th><th>Conciliado</th></tr></thead><tbody>` +
      conPend.map((d) => {
        acum[0] += d.importePendArs;
        acum[2] += d.importePendUsd;
        return `<tr class="${d.fecha === estado.dia ? 'resaltado' : ''}"><td>${dmy(d.fecha)}</td>
        <td class="num">${fmtNum(d.pendArs)}</td><td class="num">${dinero('0', d.importePendArs)}</td><td class="num">${dinero('0', acum[0])}</td>
        <td class="num">${fmtNum(d.pendUsd)}</td><td class="num">${dinero('2', d.importePendUsd)}</td><td class="num">${dinero('2', acum[2])}</td>
        <td class="tcc-suave">${esc(dmy(d.generadoEn))} ${esc(String(d.generadoEn).slice(11, 16))}</td></tr>`;
      }).join('') + '</tbody></table>';
  }

  const SERIES = [
    { campo: 'ejecutadas', nombre: 'Con débito en IBS', color: 'var(--tcc-s1)' },
    { campo: 'pendientes', nombre: 'Con débito pendiente', color: 'var(--tcc-s2)' },
    { campo: 'sinRegistro', nombre: 'Sin registro', color: 'var(--tcc-s3)' },
  ];

  function pintarGrafico(filas, box = $('tccGrafico'), alClic = clicEnDia) {
    if (filas.length === 0) {
      box.innerHTML = '<p class="tcc-suave">No hay operaciones en el período.</p>';
      return;
    }
    const W = Math.max(box.clientWidth - 16, 320);
    const H = 240;
    const m = { izq: 48, der: 8, arr: 10, aba: 26 };
    const ancho = (W - m.izq - m.der) / filas.length;
    const max = Math.max(1, ...filas.map((f) => f.ejecutadas + f.pendientes + f.sinRegistro));
    const y = (v) => m.arr + (H - m.arr - m.aba) * (1 - v / max);
    // Etiquetas dd/mm sin superponerse: una cada `paso` barras (~38 px por etiqueta).
    const paso = Math.max(1, Math.ceil(38 / ancho));
    let svg = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="Operaciones por fecha">`;
    for (let i = 0; i <= 4; i++) {
      const v = Math.round((max * i) / 4);
      svg += `<line x1="${m.izq}" x2="${W - m.der}" y1="${y(v)}" y2="${y(v)}" stroke="var(--tcc-borde)" stroke-width="1"/><text x="${m.izq - 6}" y="${y(v) + 3}" text-anchor="end">${fmtNum(v)}</text>`;
    }
    filas.forEach((f, i) => {
      const x = m.izq + i * ancho + ancho * 0.12;
      const w = Math.max(ancho * 0.76, 1);
      let base = 0;
      for (const s of SERIES) {
        const v = f[s.campo];
        if (!v) continue;
        svg += `<rect class="barra" data-fecha="${f.fecha}" x="${x}" y="${y(base + v)}" width="${w}" height="${y(base) - y(base + v)}" fill="${s.color}"${f.fecha === estado.dia ? ' stroke="var(--tcc-texto)" stroke-width="1.5"' : ''}/>`;
        base += v;
      }
      if (i % paso === 0) svg += `<text x="${x + w / 2}" y="${H - 8}" text-anchor="middle">${dm(f.fecha)}</text>`;
    });
    svg += '</svg>';
    box.innerHTML = svg + '<div class="tcc-tooltip"></div><div class="tcc-leyenda">' + SERIES.map((s) => `<span><i style="background:${s.color}"></i>${s.nombre}</span>`).join('') + '</div>';
    const tip = box.querySelector('.tcc-tooltip');
    const porFecha = new Map(filas.map((f) => [f.fecha, f]));
    box.querySelectorAll('rect.barra').forEach((r) => {
      r.addEventListener('mousemove', (ev) => {
        const f = porFecha.get(r.dataset.fecha);
        tip.innerHTML = `<b>${dmy(f.fecha)}</b><br>` + SERIES.map((s) => `${s.nombre}: ${fmtNum(f[s.campo])}`).join('<br>') + (f.generadoEn ? `<br>Conciliado: ${dmy(f.generadoEn)} ${String(f.generadoEn).slice(11, 16)}` : '');
        const rect = box.getBoundingClientRect();
        tip.style.left = `${Math.min(ev.clientX - rect.left + 12, rect.width - 180)}px`;
        tip.style.top = `${ev.clientY - rect.top + 12}px`;
        tip.style.display = 'block';
      });
      r.addEventListener('mouseleave', () => { tip.style.display = 'none'; });
      if (alClic) r.addEventListener('click', () => alClic(r.dataset.fecha));
    });
  }

  // Colores fijos por tipo de excepción (etiqueta).
  const PALETA = ['#1f4e8c', '#b42318', '#d9822b', '#2e9d6b', '#7a5af8', '#0e9384', '#c4320a', '#667085', '#dd2590', '#4e9f3d', '#9e77ed', '#ca8504', '#155eef'];
  const colorTipo = (tipo) => {
    let h = 0;
    for (const ch of String(tipo)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return PALETA[h % PALETA.length];
  };

  // Excepciones con el filtro de día, tipo y búsqueda, en el orden de la tabla.
  function excepcionesVisibles(lista) {
    const tipo = $('tccExcTipo').value;
    const q = $('tccExcBuscar').value.trim().toLowerCase();
    let filas = lista.filter((e) => !tipo || e.tipo === tipo);
    if (q) filas = filas.filter((e) => [e.comprobante, e.titular, e.cuit, e.contraparteNombre, e.contraparteCuit, e.cuenta, e.moneda, dmy(e.fecha), e.fecha, e.detalle].some((v) => String(v || '').toLowerCase().includes(q)));
    const { campo, asc } = estado.orden;
    const numericos = ['comprobante', 'cuenta', 'importe'];
    filas.sort((a, b) => {
      let r;
      if (numericos.includes(campo)) r = (Number(a[campo]) || 0) - (Number(b[campo]) || 0);
      else r = String(a[campo] || '').localeCompare(String(b[campo] || ''), 'es'); // fechas aaaa-mm-dd: orden real
      return asc ? r : -r;
    });
    return filas;
  }

  // Encabezado de la tabla de excepciones (con la columna de marcas para el admin).
  function pintarEncabezadoExc(ajustar, filas) {
    const visibles = filas.filter(esAjustable);
    const todas = visibles.length > 0 && visibles.every((e) => estado.marcadas.has(claveExc(e)));
    const marcaTh = ajustar ? `<th><input type="checkbox" id="tccAjusteTodas"${todas ? ' checked' : ''}${visibles.length ? '' : ' disabled'} title="Marcar todas las que se pueden ajustar" aria-label="Marcar todas para ajuste" /></th>` : '';
    const { campo, asc } = estado.orden;
    $('tccExc').querySelector('thead').innerHTML = `<tr>${marcaTh}${COLUMNAS_EXC.map(([c, titulo, clase]) => `<th class="ordenable${clase ? ` ${clase}` : ''}" data-orden="${c}">${titulo}${c === campo ? (asc ? ' ▲' : ' ▼') : ''}</th>`).join('')}</tr>`;
    const todasEl = $('tccAjusteTodas');
    if (todasEl) {
      todasEl.addEventListener('change', () => {
        for (const e of visibles) {
          if (todasEl.checked) estado.marcadas.add(claveExc(e));
          else estado.marcadas.delete(claveExc(e));
        }
        pintarExcepciones(excepcionesDelDia());
      });
    }
    actualizarBotonAjuste();
  }

  function marcadasDelDia() {
    if (!estado.datos) return [];
    return excepcionesDelDia().filter((e) => esAjustable(e) && estado.marcadas.has(claveExc(e)));
  }
  function actualizarBotonAjuste() {
    const btn = $('tccAjusteBtn');
    btn.style.display = puedeAjustar() && estado.datos ? '' : 'none';
    const n = marcadasDelDia().length;
    btn.disabled = n === 0;
    btn.textContent = n ? `Descargar para ajuste (${n})` : 'Descargar para ajuste';
  }

  // Una fila por movimiento que falta, con las columnas del archivo de excepciones de FX
  // (las que levanta el ajuste): Tipo;Operación;Comprobante;Movimiento;Titular;Cuenta;...
  function descargarAjuste() {
    const marcadas = marcadasDelDia();
    if (marcadas.length === 0) return;
    const cuentas = estado.datos.cuentasCredito || {};
    const imp = (c) => (c == null ? '' : (c / 100).toFixed(2).replace('.', ','));
    const lineas = [csvExcelLine(['Tipo', 'Operación', 'Comprobante', 'Movimiento', 'Titular', 'Cuenta', 'CUIT', 'Descripcion_Contraparte', 'CUIT_Contraparte', 'Moneda', 'Fecha', 'Importe', 'Usuario', 'Estado BankService', 'Detalle'])];
    let sinCuenta = 0;
    for (const e of marcadas) {
      const par = parDe(e.tipo);
      const operacion = `Loop (${par.deb}-${par.cre})`;
      // Titular y CUIT: los del archivo de BankService (Titular / CUIT titular); la
      // contraparte, el Destinatario / CUIT destinatario. Iguales en el débito y el crédito.
      const cliente = [e.titular || '', e.cuit || ''];
      const destino = [e.contraparteNombre || '', e.contraparteCuit || ''];
      const fila = (mov, cuenta, [titular, cuit], [cpNombre, cpCuit], detalle) =>
        csvExcelLine([e.tipo, operacion, e.comprobante, mov, titular, cuenta, cuit, cpNombre, cpCuit, e.moneda, dmy(e.fecha), imp(e.importe), e.usuario, e.estadoBs, detalle]);
      if (sinPar(e.tipo) === 'APPROVED sin registro en IBS') {
        if (!/^\d+$/.test(String(e.cuenta || ''))) sinCuenta++;
        lineas.push(fila(par.deb, e.cuenta || '', cliente, destino, `Débito ${par.deb} en la Caja de Ahorro del cliente. ${e.detalle}`));
      }
      const cc = (cuentas[par.cre] || {})[e.moneda] || '';
      lineas.push(fila(par.cre, cc, cliente, destino, `Crédito ${par.cre} en la Cuenta Corriente ${cc || '(sin cuenta configurada)'}. ${e.detalle}`));
    }
    if (sinCuenta && !confirm(`${sinCuenta} operación(es) marcada(s) no tienen la Caja de Ahorro del cliente: el ajuste va a rechazar su débito. ¿Descargar igual?`)) return;
    downloadCsvExcel(`ajuste-loop-${estado.dia || estado.datos.rango.desde}.csv`, lineas);
  }

  function pintarExcepciones(lista) {
    const filas = excepcionesVisibles(lista);
    $('tccExcCuenta').textContent = `${fmtNum(filas.length)} de ${fmtNum(lista.length)} excepciones`;
    const monedaCod = (m) => (m === 'USD' ? '2' : '0');
    const ajustar = puedeAjustar();
    pintarEncabezadoExc(ajustar, filas);
    const marca = (e) => {
      if (!ajustar) return '';
      if (!esAjustable(e)) return '<td></td>';
      const k = claveExc(e);
      return `<td><input type="checkbox" class="tcc-ajuste" data-clave="${esc(k)}"${estado.marcadas.has(k) ? ' checked' : ''} aria-label="Marcar para ajuste" /></td>`;
    };
    $('tccExc').querySelector('tbody').innerHTML = filas.slice(0, 5000).map((e) => `<tr>${marca(e)}
      <td><span class="tcc-pill" style="background:${colorTipo(e.tipo)}">${esc(e.tipo)}</span></td>
      <td class="num">${esc(e.comprobante)}</td><td class="num">${esc(e.cuenta || '—')}</td><td>${esc(e.titular || '—')}</td><td class="mono">${esc(e.cuit || '—')}</td>
      <td>${esc(e.contraparteNombre || '—')}</td><td class="mono">${esc(e.contraparteCuit || '—')}</td><td>${esc(e.moneda)}</td>
      <td>${esc(dmy(e.fecha))}</td><td class="num">${e.importe == null ? '—' : esc(dinero(monedaCod(e.moneda), e.importe))}</td>
      <td>${esc(e.usuario || '—')}</td><td>${esc(e.estadoBs || '—')}</td><td class="detalle">${esc(e.detalle)}</td></tr>`).join('');
  }

  // Clic en una barra: la toma como fecha a conciliar (hay que apretar Conciliar).
  function clicEnDia(dia) {
    if (!esHabil(dia)) {
      $('tccPerAviso').textContent = `El ${dmy(dia)} ${motivoNoHabil(dia)}: no se puede elegir.`;
      return;
    }
    $('tccFecha').value = dia;
    $('tccPerAviso').textContent = `Fecha a conciliar: ${dmy(dia)}. Apretá Conciliar para ver su detalle.`;
  }

  // CSV para Excel (UTF-8 con BOM, ";" y coma decimal) de lo que muestra la tabla.
  function exportarExcepciones() {
    if (!estado.datos) return;
    const filas = excepcionesVisibles(excepcionesDelDia());
    if (filas.length === 0) {
      alert('No hay excepciones para exportar con los filtros actuales.');
      return;
    }
    const lineas = [csvExcelLine(['Tipo', 'Comprobante', 'Cuenta', 'Titular', 'CUIT', 'Descripcion_Contraparte', 'CUIT_Contraparte', 'Moneda', 'Fecha', 'Importe', 'Usuario', 'Estado BankService', 'Detalle'])];
    for (const e of filas) {
      lineas.push(csvExcelLine([e.tipo, e.comprobante, e.cuenta, e.titular, e.cuit, e.contraparteNombre, e.contraparteCuit, e.moneda, dmy(e.fecha), e.importe == null ? '' : (e.importe / 100).toFixed(2).replace('.', ','), e.usuario, e.estadoBs, e.detalle]));
    }
    const sufijo = estado.dia ? estado.dia : `${estado.datos.rango.desde}-a-${sumarDias(estado.datos.rango.hasta, -1)}`;
    downloadCsvExcel(`excepciones-ca-cc-${sufijo}.csv`, lineas);
  }

  // Reporte PDF del día filtrado (o del período si se ven todos los días), generado en
  // el servidor con la última conciliación; queda una copia y su SHA-256 en el servidor.
  async function descargarPdf() {
    if (!estado.datos) return;
    const btn = $('tccPdfBtn');
    btn.disabled = true;
    $('tccEstado').textContent = 'Generando el reporte PDF...';
    try {
      const res = await apiFetch(`/api/transf-ca-cc/reporte?dia=${encodeURIComponent(estado.dia)}`);
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        $('tccEstado').textContent = data.error || 'No se pudo generar el reporte.';
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = res.headers.get('x-reporte-nombre') || 'conciliacion-ca-cc.pdf';
      a.click();
      URL.revokeObjectURL(url);
      $('tccEstado').textContent = `Reporte generado (SHA-256 ${res.headers.get('x-reporte-sha256') || '—'}); queda una copia en el servidor.`;
    } catch (err) {
      $('tccEstado').textContent = 'Error: ' + err.message;
    } finally {
      btn.disabled = false;
    }
  }



  // --- Días hábiles -------------------------------------------------------------------
  // Los campos de fecha no dejan elegir sábados, domingos ni feriados (calendario de
  // Parametría): un "Desde" se corre al próximo día hábil y un "Hasta" o "Día" al
  // anterior, con un aviso.
  const esHabil = (iso) => {
    const d = new Date(`${iso}T00:00:00Z`).getUTCDay();
    return d !== 0 && d !== 6 && !estado.feriados.has(iso);
  };
  function diaHabil(iso, paso) {
    let f = iso;
    for (let i = 0; i < 30 && !esHabil(f); i++) f = sumarDias(f, paso);
    return f;
  }
  const CAMPOS_FECHA = { tccFecha: -1, tccPerDesde: 1, tccPerHasta: -1 };
  function motivoNoHabil(iso) {
    if (estado.feriados.has(iso)) return 'es feriado';
    return new Date(`${iso}T00:00:00Z`).getUTCDay() === 6 ? 'es sábado' : 'es domingo';
  }
  // Corrige un campo si quedó en un día no hábil. Devuelve true si lo cambió.
  function corregirFecha(id, avisar) {
    const el = $(id);
    if (!el.value || esHabil(el.value)) return false;
    const antes = el.value;
    el.value = diaHabil(antes, CAMPOS_FECHA[id]);
    if (avisar) $('tccEstado').textContent = `El ${dmy(antes)} ${motivoNoHabil(antes)}: se tomó el ${dmy(el.value)}.`;
    return true;
  }
  // Corrige todos los campos; devuelve true si cambió el período del gráfico.
  function ajustarFechas() {
    let periodo = false;
    for (const id of Object.keys(CAMPOS_FECHA)) if (corregirFecha(id, false) && id.startsWith('tccPer')) periodo = true;
    return periodo;
  }

  // --- Eventos ----------------------------------------------------------------------
  function abrir() {
    const hoy = formatDateOnlyLocal(new Date());
    // Cada vez que se abre, la fecha a conciliar es el día hábil anterior a hoy
    // (ajustarFechas la corre a un día hábil, también cuando llegan los feriados).
    $('tccFecha').value = sumarDias(hoy, -1);
    if (!$('tccPerHasta').value) $('tccPerHasta').value = hoy;
    if (!$('tccPerDesde').value) $('tccPerDesde').value = sumarDias(hoy, -30);
    ajustarFechas();
    showMainSection('transfCaCcSection');
    cargarUltimaCarga();
    pintarPeriodo();
  }

  $('tccBtn').addEventListener('click', abrir);
  $('tccCerrarBtn').addEventListener('click', () => showMainSection('flowDetail'));
  $('tccCargarBtn').addEventListener('click', cargarCsv);
  $('tccActualizarBtn').addEventListener('click', actualizar);
  $('tccFecha').addEventListener('change', () => corregirFecha('tccFecha', true));
  $('tccPerDesde').addEventListener('change', () => {
    corregirFecha('tccPerDesde', true);
    pintarPeriodo();
  });
  $('tccPerHasta').addEventListener('change', () => {
    corregirFecha('tccPerHasta', true);
    pintarPeriodo();
  });
  $('tccExcTipo').addEventListener('change', () => estado.datos && pintar());
  $('tccExcCsvBtn').addEventListener('click', exportarExcepciones);
  $('tccSoloPendientes').addEventListener('change', pintarPeriodo);
  $('tccPdfBtn').addEventListener('click', descargarPdf);
  $('tccExcBuscar').addEventListener('input', () => estado.datos && pintarExcepciones(excepcionesDelDia()));
  pintarEncabezadoExc(false, []);
  // Orden por columna (delegado: el encabezado se vuelve a armar en cada pintado).
  $('tccExc').querySelector('thead').addEventListener('click', (ev) => {
    const th = ev.target.closest('th.ordenable');
    if (!th) return;
    const campo = th.dataset.orden;
    estado.orden = { campo, asc: estado.orden.campo === campo ? !estado.orden.asc : true };
    if (estado.datos) pintarExcepciones(excepcionesDelDia());
  });
  $('tccExc').querySelector('tbody').addEventListener('change', (ev) => {
    const cb = ev.target.closest('input.tcc-ajuste');
    if (!cb) return;
    if (cb.checked) estado.marcadas.add(cb.dataset.clave);
    else estado.marcadas.delete(cb.dataset.clave);
    pintarEncabezadoExc(puedeAjustar(), excepcionesVisibles(excepcionesDelDia()));
  });
  $('tccAjusteBtn').addEventListener('click', descargarAjuste);
})();
