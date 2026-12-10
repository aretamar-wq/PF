const state = {
  profiles: [],
  flows: [],
  selectedFlow: null,
  lastLog: [],
  pagoPlazoFijosRows: [],
  pagoPlazoFijosFechaProcesoISO: null,
  token: sessionStorage.getItem('pf_token') || null,
  currentUser: null, // { username, role, displayName, canManageUsers } — se completa en loadMe()
};

// Wrapper de fetch para todas las llamadas a /api/*: agrega el token de sesión
// (Authorization: Bearer <token>, guardado en sessionStorage — se pierde si se
// cierra la pestaña, a propósito para una app que mueve plata) y, si el
// servidor contesta 401 (sesión inválida/expirada/usuario deshabilitado en el
// medio), limpia la sesión y vuelve a mostrar la pantalla de login en vez de
// dejar que cada llamador tenga que manejarlo por separado.
async function apiFetch(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;

  const res = await fetch(path, { ...options, headers });

  if (res.status === 401 && path !== '/api/login') {
    clearSession();
    showLoginScreen();
  }

  return res;
}

function clearSession() {
  state.token = null;
  state.currentUser = null;
  sessionStorage.removeItem('pf_token');
}

function showLoginScreen() {
  document.getElementById('loginScreen').style.display = '';
  document.getElementById('appShell').style.display = 'none';
}

function showAppShell() {
  document.getElementById('loginScreen').style.display = 'none';
  document.getElementById('appShell').style.display = '';
}

async function login(username, password) {
  const res = await fetch('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const data = await res.json();

  if (!res.ok) {
    throw new Error((data && data.error) || 'No se pudo iniciar sesión.');
  }

  state.token = data.token;
  sessionStorage.setItem('pf_token', data.token);
}

async function logout() {
  try {
    await apiFetch('/api/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  } catch (err) {
    // Si falla la llamada de red, igual se limpia la sesión del lado del cliente.
  }
  clearSession();
  showLoginScreen();
}

async function loadMe() {
  const res = await apiFetch('/api/me');
  if (!res.ok) throw new Error('Sesión inválida.');
  state.currentUser = await res.json();

  document.getElementById('currentUserInfo').textContent =
    `${state.currentUser.displayName || state.currentUser.username} (${state.currentUser.role})`;
  document.getElementById('usersBtn').style.display = state.currentUser.canManageUsers ? '' : 'none';
  document.getElementById('parametriaBtn').style.display = state.currentUser.canManageParametria ? '' : 'none';
  // El buscador de certificado/clave pega contra /api/certs-browse, que el
  // servidor rechaza igual que Parametría para roles sin ese permiso — acá
  // solo se oculta el botón, no es la única defensa.
  document.getElementById('browseCertPathBtn').style.display = state.currentUser.canManageParametria ? '' : 'none';

  const isReadOnly = state.currentUser.role === 'lectura';
  document.getElementById('readOnlyNotice').style.display = isReadOnly ? '' : 'none';
  aplicarSoloConciliaciones();
  // Perfiles de conexión (ver, elegir, editar y Probar token): solo admin. Los demás
  // ejecutan con el perfil predeterminado que fija el servidor.
  const perfiles = !!state.currentUser.canManageProfiles;
  for (const el of [document.getElementById('profileSelect'), document.querySelector('label[for="profileSelect"]'), document.querySelector('#mainMenuList .main-menu-group')]) {
    if (el) el.style.display = perfiles ? '' : 'none';
  }
}

// Rol 'conciliador': solo ve las conciliaciones (con IBS, Loop y FX). Se ocultan la
// lista de flows, los perfiles y las demás opciones del menú; el servidor igual
// rechaza con 403 cualquier otra ruta de la API.
const soloConciliaciones = () => !!(state.currentUser && state.currentUser.soloConciliaciones);
function aplicarSoloConciliaciones() {
  const solo = soloConciliaciones();
  const ocultar = (el) => { if (el) el.style.display = solo ? 'none' : ''; };
  ocultar(document.getElementById('flowsGrupo'));
  if (solo) document.getElementById('ajustesGrupo').style.display = 'none';
  for (const id of ['outputFilesBtn', 'dashboardBtn']) ocultar(document.getElementById(id).closest('li'));
  for (const id of ['closeConciliacionIbsBtn', 'tccCerrarBtn', 'fxCerrarBtn']) ocultar(document.getElementById(id));
  if (solo) {
    document.getElementById('parametriaBtn').closest('li').style.display = 'none';
    document.getElementById('usersBtn').closest('li').style.display = 'none';
  } else {
    document.getElementById('parametriaBtn').closest('li').style.display = '';
    document.getElementById('usersBtn').closest('li').style.display = '';
  }
}

async function loadProfiles() {
  const res = await apiFetch('/api/profiles');
  state.profiles = await res.json();

  const select = document.getElementById('profileSelect');
  const previous = select.value;
  select.innerHTML = '';
  for (const p of state.profiles) {
    const opt = document.createElement('option');
    opt.value = p.name;
    opt.textContent = p.predeterminado ? `${p.name} (predeterminado)` : p.name;
    select.appendChild(opt);
  }

  if (state.profiles.some((p) => p.name === previous)) {
    select.value = previous;
  } else if (state.profiles.length > 0) {
    select.value = state.profiles[0].name;
  }
}

async function loadFlows() {
  const res = await apiFetch('/api/flows');
  state.flows = await res.json();

  // Los flows con "grupo": "ajustes" van en la sección Ajustes del panel izquierdo
  // (debajo de Conciliaciones); el resto, en Flows.
  const list = document.getElementById('flowList');
  const ajustes = document.getElementById('ajustesList');
  list.innerHTML = '';
  ajustes.innerHTML = '';
  for (const flow of state.flows) {
    const li = document.createElement('li');
    li.textContent = flow.name;
    li.dataset.flowName = flow.name;
    li.addEventListener('click', () => selectFlow(flow.name));
    (flow.grupo === 'ajustes' ? ajustes : list).appendChild(li);
  }
  document.getElementById('ajustesGrupo').style.display = ajustes.children.length > 0 && !soloConciliaciones() ? '' : 'none';

  const primero = state.flows.find((f) => f.grupo !== 'ajustes') || state.flows[0];
  if (primero) {
    selectFlow(primero.name);
  }
}

function isCsvFlow(flow) {
  return !!flow && flow.inputMode === 'csv';
}

// Todas las secciones que ocupan el área principal (a la derecha del listado
// de flows) se muestran de una a la vez: mostrar una implica ocultar el
// resto. Ningún panel (perfil, parametría, usuarios, archivos de salida) se
// abre como <dialog> flotante, todos reemplazan el contenido de esta área.
const MAIN_SECTION_IDS = ['flowDetail', 'outputFilesSection', 'dashboardSection', 'conciliacionIbsSection', 'transfCaCcSection', 'fxSection', 'informePendientesSection', 'profileSection', 'parametriaSection', 'usersSection'];

function showMainSection(id) {
  // El rol 'conciliador' no tiene la vista de flows: se queda en la conciliación.
  if (id === 'flowDetail' && soloConciliaciones()) return;
  // Panel izquierdo: marca la conciliación abierta; al salir de flows, desmarca el flow.
  for (const li of document.querySelectorAll('#conciliacionesList li')) li.classList.toggle('selected', li.dataset.seccion === id);
  if (id !== 'flowDetail') for (const li of document.querySelectorAll('#flowList li, #ajustesList li')) li.classList.remove('selected');
  for (const sectionId of MAIN_SECTION_IDS) {
    document.getElementById(sectionId).style.display = sectionId === id ? '' : 'none';
  }
  // El auto-refresh de 5 minutos del Dashboard solo tiene sentido mientras
  // ese panel está a la vista — si se navega a cualquier otra sección hay
  // que frenarlo (ver openDashboardSection más abajo), si no seguiría
  // pegándole a /api/dashboard de fondo para siempre.
  if (id !== 'dashboardSection' && typeof stopDashboardAutoRefresh === 'function') {
    stopDashboardAutoRefresh();
  }
}

function selectFlow(name) {
  // Si algún otro panel está mostrado en vez de flowDetail, elegir un flow de
  // la lista tiene que volver a la vista normal.
  showMainSection('flowDetail');

  state.selectedFlow = state.flows.find((f) => f.name === name) || null;

  document.querySelectorAll('#flowList li, #ajustesList li').forEach((li) => {
    li.classList.toggle('selected', li.dataset.flowName === name);
  });

  document.getElementById('flowDescription').textContent = state.selectedFlow
    ? state.selectedFlow.description
    : 'Elegí un flow de la lista.';

  const inputs = (state.selectedFlow && state.selectedFlow.inputs) || [];
  const form = document.getElementById('inputsForm');
  const csvSection = document.getElementById('csvInputSection');
  const csvFileInput = document.getElementById('csvFileInput');
  const pagoPlazoFijosSection = document.getElementById('pagoPlazoFijosSection');

  form.innerHTML = '';
  csvFileInput.value = '';
  document.getElementById('csvProgress').textContent = '';
  hideCsvSummary();
  hideSqlResult();
  state.pagoPlazoFijosRows = [];
  state.pagoPlazoFijosFechaProcesoISO = null;
  document.getElementById('pagoPlazoFijosProgress').textContent = '';
  document.getElementById('pagoPlazoFijosResult').style.display = 'none';
  document.getElementById('confirmarPagoPlazoFijosBtn').disabled = true;
  hideCsvSummary('pagoPlazoFijosSummary');

  if (isPagoPlazoFijosFlow(state.selectedFlow)) {
    form.style.display = 'none';
    csvSection.style.display = 'none';
    pagoPlazoFijosSection.style.display = '';
    // Esta corrida no se arma llenando un form ni subiendo un CSV: no tiene
    // sentido mostrar la tabla de log paso a paso genérica ni el botón
    // "Ejecutar flow" (ver runFlow/updateRunButtonState) — el disparo es
    // "Buscar..." + "Confirmar y pagar" dentro de #pagoPlazoFijosSection.
    document.getElementById('logTable').style.display = 'none';
    document.getElementById('runBtn').style.display = 'none';
  } else if (isCsvFlow(state.selectedFlow)) {
    form.style.display = 'none';
    csvSection.style.display = '';
    pagoPlazoFijosSection.style.display = 'none';
    document.getElementById('runBtn').style.display = '';
    // Para flows con inputMode: "csv" no se muestra la tabla de log paso a
    // paso (queda solo el resumen ok/error por paso, en #csvSummary) — el
    // detalle completo de cada request/response sigue quedando en
    // logs/http.log si hace falta revisarlo.
    document.getElementById('logTable').style.display = 'none';
    const columnList = inputs.map((i) => i.label || i.variableName).join(', ');
    document.getElementById('csvColumnsHint').textContent =
      `La primera línea del CSV es el encabezado (se ignora). Orden de columnas: ${columnList}.`;
    // Si hay una corrida de este flow en curso en el servidor, se muestra su avance.
    retomarCorridas(state.selectedFlow.name);
  } else {
    form.style.display = '';
    csvSection.style.display = 'none';
    pagoPlazoFijosSection.style.display = 'none';
    document.getElementById('runBtn').style.display = '';
    // Un flow con un step SQL tampoco muestra la tabla de log: la respuesta
    // es una tabla más legible en su propio panel (#sqlResultPanel) que como
    // fila de la tabla genérica. El detalle completo sigue en logs/http.log
    // y en "Guardar log...".
    document.getElementById('logTable').style.display = isSqlFlow(state.selectedFlow) ? 'none' : '';

    for (const input of inputs) {
      const label = document.createElement('label');
      label.textContent = input.label || input.variableName;

      let field;
      if (input.type === 'select' && Array.isArray(input.options)) {
        field = document.createElement('select');
        field.name = input.variableName;
        for (const opt of input.options) {
          const optionEl = document.createElement('option');
          optionEl.value = opt.value;
          optionEl.textContent = opt.label;
          field.appendChild(optionEl);
        }
        if (input.defaultValue != null) field.value = input.defaultValue;
      } else if (input.type === 'textarea') {
        field = document.createElement('textarea');
        field.name = input.variableName;
        field.rows = 4;
        field.value = input.defaultValue || '';
      } else {
        field = document.createElement('input');
        field.name = input.variableName;
        field.value = input.defaultValue || '';
        if (input.secret) field.type = 'password';
      }

      label.appendChild(field);
      form.appendChild(label);
    }
  }

  updateRunButtonState();
}

function updateRunButtonState() {
  const flow = state.selectedFlow;
  let enabled = !!flow;
  if (isCsvFlow(flow)) {
    const csvFileInput = document.getElementById('csvFileInput');
    enabled = enabled && csvFileInput.files && csvFileInput.files.length > 0;
  }
  // El servidor es quien realmente hace cumplir esto (rechaza /api/run con 403
  // para rol 'lectura', ver server.ps1) — acá solo se evita el viaje de ida y
  // vuelta ocultando/deshabilitando el botón para un rol que ya sabemos que no
  // puede ejecutar nada.
  if (state.currentUser && state.currentUser.role === 'lectura') {
    enabled = false;
  }
  document.getElementById('runBtn').disabled = !enabled;
}

// Parsea una línea de CSV respetando comillas envolventes: un campo que
// arranca con " puede contener comas (no corta ahí) hasta la comilla de
// cierre, y "" adentro de un campo entrecomillado es una comilla literal
// (misma regla que usa Excel al exportar). Sin esto, "Apellido y Nombre"
// con el formato típico "APELLIDO, Nombre" partía la fila en dos columnas
// de más y desalineaba todo lo que venía después (importe/plazo/etc. en la
// columna equivocada, sin ningún error visible).
function parseCsvLine(line) {
  const cells = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"' && cell === '') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += ch;
    }
  }
  cells.push(cell.trim());
  return cells;
}

function parseCsvText(text) {
  return text
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map(parseCsvLine);
}

function formatDurationShort(ms) {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

function hideCsvSummary(targetId = 'csvSummary') {
  const summaryEl = document.getElementById(targetId);
  summaryEl.style.display = 'none';
  summaryEl.innerHTML = '';
}

// Traduce una entry en Error a una etiqueta corta de motivo, cuando el step
// sabe distinguir POR QUÉ falló (ver isVariableMismatch/isBusinessRejection
// en flowEngine.js — hoy solo los steps de "Transferencia DEBIN - File" los
// usan). Un step que no distingue motivos, o una entry que ni siquiera llegó
// a correr (un step anterior de la misma fila falló antes), cae en un cubo
// genérico — sigue sumando al total de "con error" igual, solo que sin
// desglose.
function classifyStepErrorType(entry) {
  if (!entry) return 'No se llegó a ejecutar';
  if (entry.isVariableMismatch) return 'CUIT no coincide con el CBU';
  if (entry.isBusinessRejection) return entry.businessRejectionMessage || 'Rechazo de negocio';
  return 'Otro motivo';
}

// stepCounts es un array paralelo a flow.steps: stepCounts[i] = { ok, error }
// contando, por cada fila del CSV, si ese paso terminó en 'Success' o no
// (no ejecutado por una fila mal formada, por una falla de red, o porque un
// paso anterior de la misma fila falló, cuenta como error de ese paso).
// contraasientoCounts (opcional) cuenta, por fila, si se dispararon
// contra-asientos (onFailureSteps del flow, ver flowEngine.js) y si
// terminaron bien o no — ver runFlowFromCsv. Solo se muestra la línea si
// alguna fila los disparó (la mayoría de las corridas nunca los necesita).
function renderCsvSummary(flow, totalRows, stepCounts, contraasientoCounts, targetId = 'csvSummary') {
  const summaryEl = document.getElementById(targetId);
  const lines = [`<div><strong>Total de registros: ${totalRows}</strong></div>`];
  flow.steps.forEach((step, idx) => {
    const { ok, error, skipped, errorTypes } = stepCounts[idx];
    const skippedHtml = skipped > 0 ? ` / <span>${skipped} sin ejecutar (Circuito = 1)</span>` : '';
    // Desglose de motivos de error (opcional): además de cuántas filas
    // fallaron, cuántas por cada motivo puntual que el step sepa distinguir
    // (ver classifyStepErrorType) — así el semáforo no solo dice "hay
    // errores", dice de qué tipo son sin tener que abrir el CSV de errores.
    const errorTypeEntries = Object.entries(errorTypes || {}).filter(([, count]) => count > 0);
    const errorTypesHtml =
      errorTypeEntries.length > 0
        ? ` <span class="muted">(${errorTypeEntries.map(([label, count]) => `${count} ${escapeHtml(label)}`).join(', ')})</span>`
        : '';
    lines.push(
      `<div>${escapeHtml(step.name)}: ` +
        `<span class="status-Success">${ok} correcto(s)</span> / ` +
        `<span class="status-Error">${error} con error</span>${errorTypesHtml}${skippedHtml}</div>`
    );
  });
  if (contraasientoCounts && (contraasientoCounts.ok > 0 || contraasientoCounts.error > 0)) {
    lines.push(
      `<div>Contra-asientos (reversión por alta de PF fallida): ` +
        `<span class="status-Success">${contraasientoCounts.ok} correcto(s)</span> / ` +
        `<span class="status-Error">${contraasientoCounts.error} con error</span></div>`
    );
  }
  summaryEl.innerHTML = lines.join('');
  summaryEl.style.display = '';
}

// Genérico para cualquier flow cuyo último step sea "type": "sql" — hoy solo
// "Recupera cuentas (SQL)" (oculto de la lista pero se puede correr por
// nombre), pero sirve para cualquier otro flow SQL que se agregue después.
function isSqlFlow(flow) {
  return !!flow && Array.isArray(flow.steps) && flow.steps.some((step) => step.type === 'sql');
}

// Mismo formato que modules/FlowEngine.psm1 genera para {{idMensajeGenerado}}
// (PFC + yyyyMMddHHmmssfff, con milisegundos al final para que no se repita
// entre filas de un mismo archivo). Se genera acá (no solo en el servidor) y
// se manda como input por fila para que "Alta de Plazo Fijos - File" lo
// use (un input del usuario pisa la variable de sistema del mismo nombre) —
// así el cliente sabe el valor exacto que se usó en cada fila, para poder
// agregarlo al final de "Descargar detalle de Plazos Fijos..." (el
// servidor no lo devuelve en la respuesta).
function generateIdMensaje() {
  const now = new Date();
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  const stamp =
    now.getFullYear().toString() +
    pad(now.getMonth() + 1) +
    pad(now.getDate()) +
    pad(now.getHours()) +
    pad(now.getMinutes()) +
    pad(now.getSeconds()) +
    pad(now.getMilliseconds(), 3);
  return `PFC${stamp}`;
}

// No es un flow CSV ni manual: no tiene inputs para llenar a mano ni un
// archivo para subir. Las filas a procesar (una por plazo fijo a pagar)
// salen de una consulta al servidor (GET /api/plazos-fijos-a-pagar, ver
// buscarPlazosFijosAPagar) — ver #pagoPlazoFijosSection en index.html y
// runPagoPlazoFijos más abajo.
function isPagoPlazoFijosFlow(flow) {
  return !!flow && flow.name === 'Pago de Plazo Fijos';
}

// Flow de consulta de estado de una transferencia DEBIN (lo usa "Consultar estados"
// de la conciliación; en las corridas de archivo lo corre el servidor).
const DEBIN_CONSULTAR_FLOW_NAME = 'Consulta DEBIN (solo)';

// Todas las columnas de dbnconsulta-...csv que salen de la respuesta de
// "Consulta DEBIN (solo)" (todo lo que trae params.response, sin recortar
// nada — se pidió explícitamente el detalle completo, no un resumen) más
// las 3 de identificación (idMensaje/idComprobante/idOperacion, agregadas
// aparte) y errorConsulta. Usado tanto para inicializar la fila en blanco
// como para el encabezado del CSV — un solo lugar
// donde agregar una columna si Nova-Link suma un campo nuevo al futuro.
const DEBIN_CONSULTA_COLUMNS = [
  'numError', 'titulo', 'mensaje', 'debugSrc', 'debugDesc', 'responseId',
  'codigoRespuesta', 'descripcionRespuesta', 'evaluacionReglas', 'evaluacionPuntaje',
  'operacionId',
  'compradorCodigo', 'compradorTitular', 'compradorCuit',
  'compradorCuentaBanco', 'compradorCuentaSucursal', 'compradorCuentaTerminal',
  'compradorCuentaAlias', 'compradorCuentaCbu', 'compradorCuentaEsTitular',
  'compradorCuentaMoneda', 'compradorCuentaTipo', 'compradorCuentaEndpointId',
  'compradorEstadoDescripcion', 'compradorEstadoCodigo',
  'detalleFecha', 'detalleConcepto', 'detalleIdUsuario', 'detalleIdComprobante',
  'detalleMoneda', 'detalleImporte', 'detalleDevolucion', 'detalleImporteComision',
  'detalleComision', 'detalleFechaExpiracion', 'detalleDescripcion',
  'detalleIdOperacionOriginal', 'detallePaymentReference', 'detalleCodigoPostal',
  'detalleMcc', 'detalleDevolucionParcial', 'detalleForzado',
  'vendedorCodigo', 'vendedorTitular', 'vendedorCuit',
  'vendedorCuentaBanco', 'vendedorCuentaSucursal', 'vendedorCuentaTerminal',
  'vendedorCuentaAlias', 'vendedorCuentaCbu', 'vendedorCuentaEsTitular',
  'vendedorCuentaMoneda', 'vendedorCuentaTipo', 'vendedorCuentaEndpointId',
  'estadoCodigo', 'estadoDescripcion', 'garantiaOk', 'tipoOperacion', 'loteId', 'fechaNegocio',
];

function debinVal(x) {
  return x != null ? x : '';
}

// Aplana la respuesta completa de "Consulta DEBIN (solo)" (ver
// DEBIN_CONSULTA_COLUMNS) en un objeto plano para volcar en
// dbnconsulta-...csv — una entrada por columna, '' si esa rama del JSON no
// vino (nunca revienta si Nova-Link no manda algún campo opcional).
function extractDebinConsultaFields(parsed) {
  const response = (parsed && parsed.params && parsed.params.response) || {};
  const respuesta = response.respuesta || {};
  const evaluacion = respuesta.evaluacion || {};
  const operacion = response.operacion || {};
  const comprador = operacion.comprador || {};
  const compradorCuenta = comprador.cuenta || {};
  const estadoComprador = comprador.estadoComprador || {};
  const detalle = operacion.detalle || {};
  const vendedor = operacion.vendedor || {};
  const vendedorCuenta = vendedor.cuenta || {};
  const estado = operacion.estado || {};

  return {
    numError: debinVal(parsed && parsed.numError),
    titulo: debinVal(parsed && parsed.titulo),
    mensaje: debinVal(parsed && parsed.mensaje),
    debugSrc: debinVal(parsed && parsed.debug_src),
    debugDesc: debinVal(parsed && parsed.debug_desc),
    responseId: debinVal(response.id),
    codigoRespuesta: debinVal(respuesta.codigo),
    descripcionRespuesta: debinVal(respuesta.descripcion),
    evaluacionReglas: debinVal(evaluacion.reglas),
    evaluacionPuntaje: debinVal(evaluacion.puntaje),
    operacionId: debinVal(operacion.id),
    compradorCodigo: debinVal(comprador.codigo),
    compradorTitular: debinVal(comprador.titular),
    compradorCuit: debinVal(comprador.cuit),
    compradorCuentaBanco: debinVal(compradorCuenta.banco),
    compradorCuentaSucursal: debinVal(compradorCuenta.sucursal),
    compradorCuentaTerminal: debinVal(compradorCuenta.terminal),
    compradorCuentaAlias: debinVal(compradorCuenta.alias),
    compradorCuentaCbu: debinVal(compradorCuenta.cbu),
    compradorCuentaEsTitular: debinVal(compradorCuenta.esTitular),
    compradorCuentaMoneda: debinVal(compradorCuenta.moneda),
    compradorCuentaTipo: debinVal(compradorCuenta.tipo),
    compradorCuentaEndpointId: debinVal(compradorCuenta.endpointId),
    compradorEstadoDescripcion: debinVal(estadoComprador.descripcion),
    compradorEstadoCodigo: debinVal(estadoComprador.codigo),
    detalleFecha: debinVal(detalle.fecha),
    detalleConcepto: debinVal(detalle.concepto),
    detalleIdUsuario: debinVal(detalle.idUsuario),
    detalleIdComprobante: debinVal(detalle.idComprobante),
    detalleMoneda: debinVal(detalle.moneda),
    detalleImporte: debinVal(detalle.importe),
    detalleDevolucion: debinVal(detalle.devolucion),
    detalleImporteComision: debinVal(detalle.importeComision),
    detalleComision: debinVal(detalle.comision),
    detalleFechaExpiracion: debinVal(detalle.fechaExpiracion),
    detalleDescripcion: debinVal(detalle.descripcion),
    detalleIdOperacionOriginal: debinVal(detalle.idOperacionOriginal),
    detallePaymentReference: debinVal(detalle.paymentReference),
    detalleCodigoPostal: debinVal(detalle.codigoPostal),
    detalleMcc: debinVal(detalle.mcc),
    detalleDevolucionParcial: debinVal(detalle.devolucionParcial),
    detalleForzado: debinVal(detalle.forzado),
    vendedorCodigo: debinVal(vendedor.codigo),
    vendedorTitular: debinVal(vendedor.titular),
    vendedorCuit: debinVal(vendedor.cuit),
    vendedorCuentaBanco: debinVal(vendedorCuenta.banco),
    vendedorCuentaSucursal: debinVal(vendedorCuenta.sucursal),
    vendedorCuentaTerminal: debinVal(vendedorCuenta.terminal),
    vendedorCuentaAlias: debinVal(vendedorCuenta.alias),
    vendedorCuentaCbu: debinVal(vendedorCuenta.cbu),
    vendedorCuentaEsTitular: debinVal(vendedorCuenta.esTitular),
    vendedorCuentaMoneda: debinVal(vendedorCuenta.moneda),
    vendedorCuentaTipo: debinVal(vendedorCuenta.tipo),
    vendedorCuentaEndpointId: debinVal(vendedorCuenta.endpointId),
    estadoCodigo: debinVal(estado.codigo),
    estadoDescripcion: debinVal(estado.descripcion),
    garantiaOk: debinVal(operacion.garantiaOk),
    tipoOperacion: debinVal(operacion.tipo),
    loteId: debinVal(operacion.loteId),
    fechaNegocio: debinVal(operacion.fechaNegocio),
  };
}

function hideSqlResult() {
  const el = document.getElementById('sqlResultPanel');
  el.style.display = 'none';
  el.innerHTML = '';
}

// Muestra el array "rows" de la respuesta del último step SQL como una
// tabla HTML (columnas = las claves del primer row, mismo orden en que las
// devolvió la consulta) en vez de como JSON crudo en la tabla de log.
function renderSqlResult(entries) {
  const el = document.getElementById('sqlResultPanel');
  const lastEntry = entries[entries.length - 1];
  if (!lastEntry || lastEntry.status !== 'Success' || !lastEntry.responseSummary) {
    hideSqlResult();
    return;
  }

  let rows;
  try {
    const parsed = JSON.parse(lastEntry.responseSummary);
    rows = Array.isArray(parsed.rows) ? parsed.rows : [];
  } catch (err) {
    hideSqlResult();
    return;
  }

  if (rows.length === 0) {
    el.innerHTML = '<p class="muted">La consulta no devolvió ninguna fila.</p>';
    el.style.display = '';
    return;
  }

  const columns = Object.keys(rows[0]);
  const headerHtml = columns.map((col) => `<th>${escapeHtml(col)}</th>`).join('');
  const rowsHtml = rows
    .map((row) => `<tr>${columns.map((col) => `<td>${escapeHtml(row[col])}</td>`).join('')}</tr>`)
    .join('');

  el.innerHTML = (
    `<p class="muted">${rows.length} fila(s)</p>` +
    `<table><thead><tr>${headerHtml}</tr></thead><tbody>${rowsHtml}</tbody></table>`
  );
  el.style.display = '';
}

function readFileAsText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('No se pudo leer el archivo.'));
    reader.readAsText(file);
  });
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text == null ? '' : String(text);
  return div.innerHTML;
}

function formatResultCell(entry) {
  const parts = [];
  if (entry.errorMessage) parts.push(escapeHtml(entry.errorMessage));
  if (entry.responseSummary) {
    const prefix = entry.errorMessage ? 'Respuesta del servidor: ' : '';
    parts.push(prefix + escapeHtml(entry.responseSummary));
  }
  return parts.join('<br>');
}

function renderLog(entries) {
  const logBody = document.getElementById('logBody');
  logBody.innerHTML = '';
  for (const entry of entries) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${escapeHtml(entry.name)}</td>
      <td class="status-${entry.status}">${escapeHtml(entry.status)}</td>
      <td>${entry.httpStatusCode == null ? '' : entry.httpStatusCode}</td>
      <td>${entry.durationMs}</td>
      <td>${escapeHtml(entry.requestSummary)}</td>
      <td>${formatResultCell(entry)}</td>
    `;
    logBody.appendChild(tr);
  }
}

async function runFlowByName(flowName, inputs, runLogFileName) {
  const body = {
    profileName: document.getElementById('profileSelect').value,
    flowName,
    inputs,
  };
  // runLogFileName (opcional): para que varias filas de un mismo archivo CSV
  // terminen en un solo log de logs/http/ en vez de uno por fila (ver
  // runFlowFromCsv) — el servidor valida el formato antes de reusarlo, y
  // devuelve en el header X-Run-Log-File el nombre que efectivamente usó
  // (puede no ser este mismo valor, si vino vacío o inválido).
  if (runLogFileName) body.runLogFileName = runLogFileName;

  const res = await apiFetch('/api/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  const data = await res.json();

  if (!res.ok) {
    throw new Error((data && data.error) || 'Error ejecutando el flow.');
  }

  const entries = Array.isArray(data) ? data : [data];
  // Propiedad extra sobre el array de entries (no interfiere con su uso
  // normal como log de pasos) — nombre de archivo de log que usó el
  // servidor para esta corrida, para que el llamador lo reuse en la
  // siguiente fila del mismo archivo CSV.
  entries.runLogFileName = res.headers.get('x-run-log-file') || null;
  return entries;
}

async function runOnce(inputs, runLogFileName) {
  return runFlowByName(state.selectedFlow.name, inputs, runLogFileName);
}

// "Consulta DEBIN" manual: si la operación es de una transferencia de ApiCore
// (dbn_consulta) que quedó sin estado de acreditación, guarda el estado que
// devolvió Nova-Link para que la conciliación lo vea. Si no hay transferencia
// con ese id, el servidor no hace nada. Una falla acá no corta la consulta.
async function guardarEstadoConsultaDebin(idOperacion, log) {
  const lastEntry = log[log.length - 1];
  if (!idOperacion || !lastEntry || lastEntry.status !== 'Success' || !lastEntry.responseSummary) return;
  try {
    const campos = extractDebinConsultaFields(JSON.parse(lastEntry.responseSummary));
    const res = await apiFetch('/api/dbn-consulta-estado', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idOperacion, campos }),
    });
    const data = await res.json();
    if (res.ok && data.actualizadas > 0) {
      alert(`Estado guardado en ApiCore: ${data.estadoCodigo || 'sin estado'}${data.estadoDescripcion ? ' — ' + data.estadoDescripcion : ''} (${data.actualizadas} transferencia).`);
    }
  } catch (err) {
    // No es parte de la consulta: se ignora.
  }
}

async function runFlow() {
  if (!state.selectedFlow) return;

  if (isCsvFlow(state.selectedFlow)) {
    await runFlowFromCsv();
    return;
  }

  const runBtn = document.getElementById('runBtn');
  runBtn.disabled = true;
  document.getElementById('logBody').innerHTML = '';
  hideSqlResult();

  const form = document.getElementById('inputsForm');
  const inputs = {};
  new FormData(form).forEach((value, key) => {
    inputs[key] = value;
  });

  try {
    state.lastLog = await runOnce(inputs);
    renderLog(state.lastLog);
    document.getElementById('saveLogBtn').disabled = state.lastLog.length === 0;
    if (state.selectedFlow.name === 'Consulta DEBIN') await guardarEstadoConsultaDebin(inputs.idOperacion, state.lastLog);
    if (isSqlFlow(state.selectedFlow)) {
      renderSqlResult(state.lastLog);
    }
  } catch (err) {
    alert(err.message);
  } finally {
    runBtn.disabled = false;
  }
}

// Flows CSV ("Alta de Plazo Fijos - File" y "Transferencia DEBIN - File"): el
// archivo se sube al servidor, que lo procesa en segundo plano (POST /api/corridas,
// ver node/lib/corridaCsv.js). La pantalla solo muestra el avance consultando
// GET /api/corridas?id=...: si se refresca o se cierra, la corrida sigue en el
// servidor y al volver se retoma el seguimiento (ver retomarCorridas).
async function runFlowFromCsv() {
  const flow = state.selectedFlow;
  const csvFileInput = document.getElementById('csvFileInput');
  const progressEl = document.getElementById('csvProgress');
  const file = csvFileInput.files && csvFileInput.files[0];
  if (!file) return;

  const runBtn = document.getElementById('runBtn');
  runBtn.disabled = true;
  document.getElementById('logBody').innerHTML = '';
  hideCsvSummary();
  state.lastLog = [];
  progressEl.textContent = 'Subiendo el archivo al servidor...';

  try {
    const csvText = await readFileAsText(file);
    const profileSelect = document.getElementById('profileSelect');
    const res = await apiFetch('/api/corridas', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ flowName: flow.name, profileName: profileSelect ? profileSelect.value : '', fileName: file.name, csvText }),
    });
    const data = await res.json();
    if (!res.ok) {
      progressEl.textContent = data.error || 'No se pudo iniciar la corrida.';
      alert(progressEl.textContent);
      if (data.corrida) seguirCorrida(data.corrida.id);
      else runBtn.disabled = false;
      return;
    }
    csvFileInput.value = '';
    seguirCorrida(data.id, true);
  } catch (err) {
    progressEl.textContent = 'Error subiendo el archivo: ' + err.message;
    alert(progressEl.textContent);
    runBtn.disabled = false;
  }
}

// Seguimiento de una corrida del servidor: consulta el avance cada 1,5 s mientras esté
// en curso. Pinta solo si el flow de la corrida es el que está elegido en pantalla.
// Si se la vio en curso desde esta pantalla, al terminar descarga los archivos de
// salida (igual quedan en "Archivos de salida").
state.corridas = {};
function seguirCorrida(id, iniciadaAca = false) {
  if (state.corridas[id] && state.corridas[id].siguiendo) return;
  const seg = state.corridas[id] || { id, logDesde: 0, vistaEnCurso: false, descargada: false };
  seg.siguiendo = true;
  if (iniciadaAca) seg.vistaEnCurso = true;
  state.corridas[id] = seg;
  state.lastLog = [];

  const tick = async () => {
    let c;
    try {
      const res = await apiFetch(`/api/corridas?id=${encodeURIComponent(id)}&desde=${seg.logDesde}`);
      c = await res.json();
      if (!res.ok) {
        seg.siguiendo = false;
        pintarCorrida(null, c.error || 'No se pudo consultar la corrida.');
        return;
      }
    } catch (err) {
      setTimeout(tick, 3000); // error de red puntual: se reintenta
      return;
    }
    if (Array.isArray(c.log) && c.log.length > 0) {
      seg.logDesde += c.log.length;
      if (state.selectedFlow && state.selectedFlow.name === c.flowName) {
        state.lastLog = state.lastLog.concat(c.log);
        document.getElementById('saveLogBtn').disabled = state.lastLog.length === 0;
      }
    }
    if (c.estado === 'en_curso') seg.vistaEnCurso = true;
    pintarCorrida(c);
    if (c.estado === 'en_curso') {
      setTimeout(tick, 1500);
      return;
    }
    seg.siguiendo = false;
    if (seg.vistaEnCurso && !seg.descargada && c.archivos) {
      seg.descargada = true;
      for (const nombre of [c.archivos.ok, c.archivos.error, c.archivos.consulta].filter(Boolean)) {
        await downloadOutputFile(nombre);
      }
    }
  };
  tick();
}

function pintarCorrida(c, error) {
  const progressEl = document.getElementById('csvProgress');
  const runBtn = document.getElementById('runBtn');
  if (!c) {
    progressEl.textContent = error || '';
    updateRunButtonState();
    return;
  }
  if (!state.selectedFlow || state.selectedFlow.name !== c.flowName) return;
  const enCurso = c.estado === 'en_curso';
  const quien = state.currentUser && c.usuario !== state.currentUser.username ? ` Iniciada por ${c.usuario}.` : '';
  const archivo = c.fileName ? ` Archivo: ${c.fileName}.` : '';
  const avisos = (c.avisos || []).length ? ` ${c.avisos.join(' ')}` : '';
  const repetidas = c.duplicadas ? ` ${c.duplicadas} fila(s) repetida(s): no se volvieron a ejecutar y en el archivo de salida figuran con el resultado original.` : '';
  progressEl.textContent = enCurso
    ? `${c.texto}${archivo}${quien} La corrida sigue en el servidor aunque refresques o cierres esta pantalla.`
    : `${c.texto}${archivo}${quien}${repetidas}${avisos}`;
  if (c.stepCounts) renderCsvSummary(state.selectedFlow, c.total, c.stepCounts, c.contraasientoCounts);
  if (enCurso) runBtn.disabled = true;
  else updateRunButtonState();
}

// Al entrar (o al elegir un flow CSV): si hay una corrida en curso de ese flow, se
// retoma su seguimiento. Las del usuario actual además seleccionan su flow.
async function retomarCorridas(soloFlow = null) {
  try {
    const res = await apiFetch('/api/corridas');
    if (!res.ok) return;
    const data = await res.json();
    const lista = data.corridas || [];
    if (soloFlow) {
      const c = lista.find((x) => x.flowName === soloFlow && x.estado === 'en_curso');
      if (c) seguirCorrida(c.id);
      return;
    }
    const mia = lista.find((x) => x.estado === 'en_curso' && state.currentUser && x.usuario === state.currentUser.username);
    if (mia && state.flows.some((f) => f.name === mia.flowName)) {
      selectFlow(mia.flowName);
      seguirCorrida(mia.id, true);
    }
  } catch (err) {
    // Sin corridas para retomar.
  }
}

// "Buscar plazos fijos a pagar" (flow "Pago de Plazo Fijos"): trae del
// servidor los plazos fijos con fecha_vencimiento = hoy, tipo_circuito = 0
// y pf_pagado = 0 (ver findOperationsToPay en processedOperationsStore.js)
// y los muestra en una tabla para revisar antes de tocar ningún endpoint
// del banco — correrPagoPlazoFijos recién se puede apretar después de esto.
async function buscarPlazosFijosAPagar() {
  const buscarBtn = document.getElementById('buscarPagoPlazoFijosBtn');
  const confirmBtn = document.getElementById('confirmarPagoPlazoFijosBtn');
  const progressEl = document.getElementById('pagoPlazoFijosProgress');
  const resultDiv = document.getElementById('pagoPlazoFijosResult');
  const tbody = document.getElementById('pagoPlazoFijosBody');

  buscarBtn.disabled = true;
  confirmBtn.disabled = true;
  resultDiv.style.display = 'none';
  hideCsvSummary('pagoPlazoFijosSummary');
  progressEl.textContent = 'Buscando plazos fijos a pagar...';
  state.pagoPlazoFijosRows = [];

  try {
    const res = await apiFetch('/api/plazos-fijos-a-pagar');
    const data = await res.json();
    if (!res.ok) throw new Error((data && data.error) || 'Error buscando plazos fijos a pagar.');

    const rows = data.operaciones || [];
    // fechaProcesoISO (yyyy-MM-dd) es la fecha de PROCESO bancaria que ya usó
    // el servidor para esta misma búsqueda (ver handlePlazosFijosAPagarGet) —
    // se guarda acá para mandarla de vuelta como input "fechaProceso" al
    // correr cada fila (FechaMovimiento/FechaNegocio del débito y el crédito
    // tienen que ser esta fecha, no la del reloj del navegador ni la del
    // servidor al momento de "Confirmar y pagar", que puede ser más tarde).
    state.pagoPlazoFijosFechaProcesoISO = data.fechaProcesoISO;
    state.pagoPlazoFijosRows = rows;
    tbody.innerHTML = '';
    for (const row of rows) {
      const tr = document.createElement('tr');
      // Circuito '1' (solo alta) no recibe débito/crédito real al confirmar
      // — se lista igual, a título informativo, para que quede en el mismo
      // archivo de salida del día (ver confirmarPagoPlazoFijos más abajo).
      const circuitoLabel = String(row.tipoCircuito) === '1' ? '1 (solo constancia, sin movimiento)' : '0';
      tr.innerHTML = `
        <td>${escapeHtml(row.cuit)}</td>
        <td>${escapeHtml(row.apellidoNombre)}</td>
        <td>${escapeHtml(row.numeroComprobante)}</td>
        <td>${escapeHtml(row.importeNeto)}</td>
        <td>${escapeHtml(row.cajaAhorro)}</td>
        <td>${escapeHtml(row.fechaVencimiento)}</td>
        <td>${escapeHtml(circuitoLabel)}</td>
      `;
      tbody.appendChild(tr);
    }
    progressEl.textContent = `${rows.length} plazo(s) fijo(s) a pagar (fecha de proceso: ${data.fechaProceso}).`;
    resultDiv.style.display = '';
    confirmBtn.disabled = rows.length === 0;
  } catch (err) {
    progressEl.textContent = '';
    alert('Error buscando plazos fijos a pagar: ' + err.message);
  } finally {
    buscarBtn.disabled = false;
  }
}

// "Confirmar y pagar": corre el flow "Pago de Plazo Fijos" (Débito en Caja
// de Ahorro + Crédito en Cuenta Corriente, en ese orden — si el débito
// falla, flowEngine.js corta la cadena y no llega a correr el crédito, ver
// invokeFlow) una vez por cada fila que trajo buscarPlazosFijosAPagar. Todas
// las filas comparten un solo log (mismo criterio que batchLogFileName en
// runFlowFromCsv) y, al terminar, se marca pf_pagado = 1 en
// operaciones_procesadas solo para las filas donde los 2 pasos salieron
// bien — una fila con el débito en error nunca llega a marcarse (ni se
// intenta el crédito), así puede reintentarse en una corrida posterior sin
// haber tocado ninguna cuenta.
async function confirmarPagoPlazoFijos() {
  const flow = state.selectedFlow;
  const rows = state.pagoPlazoFijosRows || [];
  if (rows.length === 0) return;

  const buscarBtn = document.getElementById('buscarPagoPlazoFijosBtn');
  const confirmBtn = document.getElementById('confirmarPagoPlazoFijosBtn');
  const progressEl = document.getElementById('pagoPlazoFijosProgress');

  buscarBtn.disabled = true;
  confirmBtn.disabled = true;
  document.getElementById('logBody').innerHTML = '';
  state.lastLog = [];

  const stepCounts = flow.steps.map(() => ({ ok: 0, error: 0, skipped: 0, errorTypes: {} }));
  let batchLogFileName = `http/${generateFallbackStamp()}-${flowLogNameFallback(flow)}.log`;
  const paidOperations = [];
  // Filas circuito=1 listadas a título informativo (ver más abajo): cuentan
  // como "ok" para el resumen de la corrida (no son un error), aunque no
  // se les haya hecho ningún movimiento bancario ni se sumen a
  // paidOperations (pf_pagado sigue en 0 para ellas).
  let circuitoUnoCount = 0;
  // Filas para los 2 archivos de salida (ver más abajo, después del loop):
  // <runId>.csv (pago OK) y <runId>-error.csv (motivo del fallo) — mismo
  // criterio de "2 archivos, mismo runId" que pfout/pfouterror para "Alta
  // de Plazo Fijos - File".
  const okRows = [];
  const errorRows = [];
  const startedAt = Date.now();

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowNumber = i + 1;
    // Circuito '1' (solo alta, ver findOperationsToPay) nunca recibe débito
    // en Caja de Ahorro ni crédito en Cuenta Corriente acá — se lista en el
    // mismo archivo de salida del día solo a título informativo, sin llamar
    // a ningún endpoint del banco ni marcarse pf_pagado (no hubo pago real
    // que marcar). Solo circuito '0' corre el flow de verdad.
    const esCircuitoUno = String(row.tipoCircuito) === '1';
    progressEl.textContent = esCircuitoUno
      ? `Fila ${rowNumber} de ${rows.length} (CUIT ${row.cuit}, comprobante ${row.numeroComprobante}): circuito 1, sin movimiento bancario, solo constancia...`
      : `Pagando ${rowNumber} de ${rows.length} (CUIT ${row.cuit}, comprobante ${row.numeroComprobante})...`;

    // Un IdMensaje propio por fila (mismo criterio que runFlowFromCsv para
    // "Alta de Plazo Fijos - File"): generado acá para que quede disponible
    // en los 2 archivos de salida aunque la fila ni siquiera haya llegado a
    // llamar a ningún endpoint del banco (fila sin Caja de Ahorro, ver
    // abajo) — el server también lo genera si no se lo mandamos
    // (idMensajeGenerado), pero entonces el cliente nunca se entera de cuál
    // usó.
    const rowIdMensaje = generateIdMensaje();

    if (esCircuitoUno) {
      const pagoRow = {
        idMensaje: rowIdMensaje,
        cuit: row.cuit,
        apellidoNombre: row.apellidoNombre || '',
        numeroComprobante: row.numeroComprobante,
        importe: row.importeNeto || '',
        cajaAhorro: row.cajaAhorro || '',
        fechaVencimiento: row.fechaVencimiento || '',
        circuito: '1',
      };
      okRows.push(pagoRow);
      circuitoUnoCount++;
      const infoEntry = {
        name: `Fila ${rowNumber} — Circuito 1 (solo constancia, sin movimiento bancario)`,
        status: 'Success',
        requestSummary: null,
        responseSummary: null,
        httpStatusCode: null,
        durationMs: 0,
        errorMessage: null,
      };
      state.lastLog = state.lastLog.concat([infoEntry]);
      document.getElementById('saveLogBtn').disabled = state.lastLog.length === 0;
      renderCsvSummary(flow, rows.length, stepCounts, null, 'pagoPlazoFijosSummary');
      continue;
    }

    let rowEntries;
    if (!row.cajaAhorro) {
      // Sin cuenta de Caja de Ahorro guardada (dato faltante de una
      // instalación anterior a esta columna, o de un alta hecha antes de
      // que se empezara a guardar) no se llama a ningún endpoint del
      // banco — mismo criterio de seguridad que accountLookupError en
      // runFlowFromCsv para "Alta de Plazo Fijos - File".
      rowEntries = [
        {
          name: '1. Débito en Caja de Ahorro',
          status: 'Error',
          requestSummary: null,
          responseSummary: null,
          httpStatusCode: null,
          durationMs: 0,
          errorMessage: `No hay cuenta de Caja de Ahorro guardada para el CUIT ${row.cuit} (comprobante ${row.numeroComprobante}).`,
        },
      ];
    } else {
      const inputs = {
        cuit: row.cuit,
        apellidoNombre: row.apellidoNombre || '',
        numeroComprobante: row.numeroComprobante,
        importe: row.importeNeto || '',
        cajaAhorro: row.cajaAhorro,
        idMensajeGenerado: rowIdMensaje,
        // FechaMovimiento/FechaNegocio/FechayHoraMensaje del débito y el
        // crédito tienen que ser la fecha de PROCESO bancaria (la misma que
        // ya se usó para buscar esta fila, ver buscarPlazosFijosAPagar), no
        // la del reloj al momento de "Confirmar y pagar" — por eso viaja
        // como input en vez de dejar que el flow use {{nowDate}}.
        fechaProceso: state.pagoPlazoFijosFechaProcesoISO,
      };
      try {
        rowEntries = await runFlowByName(flow.name, inputs, batchLogFileName);
        batchLogFileName = rowEntries.runLogFileName || batchLogFileName;
      } catch (err) {
        rowEntries = [
          {
            name: '1. Débito en Caja de Ahorro',
            status: 'Error',
            requestSummary: null,
            responseSummary: null,
            httpStatusCode: null,
            durationMs: 0,
            errorMessage: err.message,
          },
        ];
      }
    }

    for (let s = 0; s < flow.steps.length; s++) {
      const entry = rowEntries[s];
      if (entry && entry.status === 'Success') {
        stepCounts[s].ok++;
      } else {
        stepCounts[s].error++;
        const errorType = classifyStepErrorType(entry);
        stepCounts[s].errorTypes[errorType] = (stepCounts[s].errorTypes[errorType] || 0) + 1;
      }
    }

    const allOk = rowEntries.length === flow.steps.length && rowEntries.every((entry) => entry.status === 'Success');
    // "Datos del pago del PF": los mismos datos con los que se corrió la
    // fila (numeroComprobante/cuit/apellidoNombre/importe/cajaAhorro/
    // fechaVencimiento) más el IdMensaje que se le generó — iguales en el
    // archivo OK y en el de error, este último con "motivo" al final.
    const pagoRow = {
      idMensaje: rowIdMensaje,
      cuit: row.cuit,
      apellidoNombre: row.apellidoNombre || '',
      numeroComprobante: row.numeroComprobante,
      importe: row.importeNeto || '',
      cajaAhorro: row.cajaAhorro || '',
      fechaVencimiento: row.fechaVencimiento || '',
      circuito: '0',
    };
    if (allOk) {
      const paidOperation = { cuit: row.cuit, numeroComprobante: row.numeroComprobante, idMensaje: rowIdMensaje };
      paidOperations.push(paidOperation);
      okRows.push(pagoRow);
      // Marcar pf_pagado ACÁ, fila por fila, no solo en el bloque final de
      // más abajo — mismo motivo que el registro incremental en
      // runFlowFromCsv (ver comentario ahí): si el proceso se corta a mitad
      // de camino, este pago YA hecho en el banco (débito en Caja de Ahorro)
      // queda igual marcado, y un reintento del mismo archivo no lo vuelve a
      // pagar. markOperationsPaid (ver processedOperationsStore.js) es un
      // UPDATE por cuit+numeroComprobante: llamarlo de nuevo en el bloque
      // final no tiene efecto extra.
      try {
        await apiFetch('/api/plazos-fijos-pagados', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ operations: [paidOperation] }),
        });
      } catch (err) {
        // Sin acción: el bloque final al terminar el archivo reintenta
        // marcar como pagadas todas las operaciones exitosas igual.
      }
    } else {
      const failedEntry = rowEntries.find((entry) => entry.status !== 'Success' && entry.errorMessage);
      errorRows.push({ ...pagoRow, motivo: failedEntry ? failedEntry.errorMessage : '' });
    }

    renderCsvSummary(flow, rows.length, stepCounts, null, 'pagoPlazoFijosSummary');

    const prefixed = rowEntries.map((entry) => ({ ...entry, name: `Fila ${rowNumber} — ${entry.name}` }));
    state.lastLog = state.lastLog.concat(prefixed);
    document.getElementById('saveLogBtn').disabled = state.lastLog.length === 0;
  }

  let doneText = `Listo: ${rows.length} plazo(s) fijo(s) procesado(s) en ${formatDurationShort(Date.now() - startedAt)}` +
    (circuitoUnoCount > 0 ? ` (${circuitoUnoCount} de circuito 1, sin movimiento bancario, solo constancia).` : '.');

  // 2 archivos de salida, mismo runId (atado al log de esta corrida, igual
  // que pfout/pfouterror): <runId>.csv (pagos OK) y <runId>-error.csv
  // (fallidos, con el motivo).
  const runId = deriveRunId(batchLogFileName, flow);
  let okFileName = null;
  let errorFileName = null;
  if (okRows.length > 0) {
    const headers = ['idMensaje', 'cuit', 'apellidoNombre', 'numeroComprobante', 'importe', 'cajaAhorro', 'fechaVencimiento', 'circuito'];
    const lines = [headers.join(',')];
    for (const r of okRows) lines.push(headers.map((h) => csvEscape(r[h])).join(','));
    okFileName = await saveOutputFile(runId, 'ok', null, lines.join('\r\n'));
  }
  if (errorRows.length > 0) {
    const headers = ['idMensaje', 'cuit', 'apellidoNombre', 'numeroComprobante', 'importe', 'cajaAhorro', 'fechaVencimiento', 'circuito', 'motivo'];
    const lines = [headers.join(',')];
    for (const r of errorRows) lines.push(headers.map((h) => csvEscape(r[h])).join(','));
    errorFileName = await saveOutputFile(runId, 'error', null, lines.join('\r\n'));
  }
  const savedFiles = [okFileName, errorFileName].filter(Boolean);
  if (savedFiles.length > 0) {
    doneText += ` Guardado en files/: ${savedFiles.join(', ')}.`;
  }

  if (paidOperations.length > 0) {
    try {
      const res = await apiFetch('/api/plazos-fijos-pagados', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operations: paidOperations }),
      });
      if (!res.ok) {
        let data = null;
        try {
          data = await res.json();
        } catch (err) {
          // Respuesta de error sin body JSON — se avisa igual, solo que sin
          // el detalle de data.error.
        }
        throw new Error((data && data.error) || `HTTP ${res.status}`);
      }
      doneText += ` ${paidOperations.length} marcado(s) como pagado(s).`;
    } catch (err) {
      // Los pagos que sí se hicieron en el banco no quedan marcados como
      // pagados en operaciones_procesadas — hay que avisar, no fallar en
      // silencio (mismo criterio que el aviso post register-operations en
      // runFlowFromCsv).
      alert('Atención: los pagos se hicieron pero no se pudieron marcar como pagados en la base: ' + err.message);
    }
  }

  if (batchLogFileName) {
    // pasosOk incluye las filas circuito=1 (listadas sin movimiento
    // bancario, pero no son un error) además de las realmente pagadas —
    // ver circuitoUnoCount más arriba.
    const pasosOk = paidOperations.length + circuitoUnoCount;
    await postRunSummary(batchLogFileName, flow.name, okFileName, errorFileName, pasosOk, rows.length - pasosOk);
  }

  progressEl.textContent = doneText;
  buscarBtn.disabled = false;
  confirmBtn.disabled = false;
}

document.getElementById('buscarPagoPlazoFijosBtn').addEventListener('click', buscarPlazosFijosAPagar);
document.getElementById('confirmarPagoPlazoFijosBtn').addEventListener('click', confirmarPagoPlazoFijos);

function saveLog() {
  const lines = state.lastLog
    .map((e) => {
      let text = `[${e.status}] ${e.name} (${e.durationMs} ms)\n`;
      text += `  Request : ${e.requestSummary || ''}\n`;
      text += `  Response: HTTP ${e.httpStatusCode == null ? '' : e.httpStatusCode} - ${e.responseSummary || ''}\n`;
      if (e.errorMessage) text += `  Error   : ${e.errorMessage}\n`;
      return text;
    })
    .join('\n');

  const blob = new Blob([lines], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `flow-log-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`;
  a.click();
  URL.revokeObjectURL(url);
}

// Dispara la descarga del navegador para un archivo de texto ya generado en
// memoria (mismo patrón que saveLog para el log en .txt).
// CSV para abrir en Excel con configuración argentina: UTF-8 con marca (BOM) para
// los acentos, ";" de separador y coma decimal en los importes.
function csvExcelLine(values) {
  return values.map((v) => {
    const s = v == null ? '' : String(v);
    return /[";\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }).join(';');
}

function downloadCsvExcel(fileName, lines) {
  downloadTextFile(fileName, '\uFEFF' + lines.join('\r\n') + '\r\n', 'text/csv;charset=utf-8');
}

// Regenera el dbnconsulta-...csv de un día entero desde dbn_consulta (mismas
// columnas que el archivo que se guarda al terminar cada corrida).
async function generarDbnConsultaDia() {
  const fecha = document.getElementById('dbnConsultaDiaFecha').value;
  if (!fecha) {
    alert('Elegí la fecha del día.');
    return;
  }
  const btn = document.getElementById('dbnConsultaDiaBtn');
  btn.disabled = true;
  try {
    const res = await apiFetch(`/api/dbn-consulta-dia?fecha=${encodeURIComponent(fecha)}`);
    const data = await res.json();
    if (!res.ok) {
      alert(data.error || 'No se pudo generar el archivo.');
      return;
    }
    if (data.rows.length === 0) {
      alert(`No hay transferencias registradas el ${fecha}.`);
      return;
    }
    const headers = [
      'idMensaje', 'idComprobante', 'idOperacion',
      'creditoCuit', 'creditoCbu', 'creditoTitular',
      'debitoCuit', 'debitoCbu', 'debitoTitular',
      'moneda', 'importe',
      'codigoRespuestaTransferencia', 'descripcionRespuestaTransferencia', 'realizado',
      ...DEBIN_CONSULTA_COLUMNS, 'errorConsulta',
    ];
    const lines = [headers.join(',')];
    for (const r of data.rows) {
      const valores = {
        idMensaje: r.id_mensaje, idComprobante: r.id_comprobante, idOperacion: r.id_operacion,
        creditoCuit: r.credito_cuit, creditoCbu: r.credito_cbu, creditoTitular: r.credito_titular,
        debitoCuit: r.debito_cuit, debitoCbu: r.debito_cbu, debitoTitular: r.debito_titular,
        moneda: r.moneda, importe: r.importe,
        codigoRespuestaTransferencia: r.codigo_respuesta, descripcionRespuestaTransferencia: r.descripcion_respuesta,
        realizado: r.realizado, errorConsulta: r.error_consulta,
        ...r.extra,
      };
      lines.push(headers.map((h) => csvEscape(valores[h])).join(','));
    }
    downloadTextFile(`dbnconsulta-${fecha}.csv`, lines.join('\r\n'), 'text/csv');
  } finally {
    btn.disabled = false;
  }
}

function downloadTextFile(fileName, content, mimeType) {
  const blob = new Blob([content], { type: mimeType || 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
}

function csvEscape(value) {
  const str = value == null ? '' : String(value);
  if (/[",\n]/.test(str)) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

// Mismo algoritmo de slug que flowNameSlug en node/lib/flowEngine.js — tiene
// que dar exactamente el mismo resultado, si no un log y sus archivos de
// salida terminan con nombres que no matchean.
function flowNameSlugFallback(name) {
  return (
    String(name || 'flow')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'flow'
  );
}

// Mismo criterio que flowLogName en node/lib/flowEngine.js: si el flow trae
// logAlias (ver /api/flows), se usa tal cual (sanitizado, sin forzar
// minúscula) en vez del slug automático del name completo — ver "Alta-PF"
// en Flows/plazo-fijo-cocos-files-sql.json. flowLike puede ser el flow
// entero o directamente un nombre (string) cuando no hay flow object a
// mano (ej. DEBIN_CONSULTAR_FLOW_NAME).
function flowLogNameFallback(flowLike) {
  const flowObj = typeof flowLike === 'string' ? { name: flowLike } : flowLike || {};
  const alias = flowObj.logAlias ? String(flowObj.logAlias).trim() : '';
  if (!alias) return flowNameSlugFallback(flowObj.name);
  const sanitized = alias.replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return sanitized || flowNameSlugFallback(flowObj.name);
}

// ddMMyyyyHHmmss + 4 dígitos (milisegundos, para que no choque con otra
// corrida en el mismo segundo) — 18 dígitos en total, mismo largo que
// espera RUN_ID_PATTERN del lado del servidor. Solo se usa en el fallback
// de deriveRunId.
function generateFallbackStamp() {
  const now = new Date();
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  return (
    pad(now.getDate()) +
    pad(now.getMonth() + 1) +
    now.getFullYear() +
    pad(now.getHours()) +
    pad(now.getMinutes()) +
    pad(now.getSeconds()) +
    pad(now.getMilliseconds(), 4).slice(0, 4)
  );
}

// El runId de los archivos de salida es EL MISMO que ya tiene el log de esa
// corrida (logFileName, devuelto por /api/run — ver batchLogFileName en
// runFlowFromCsv): así "Archivos de salida" los encuentra por nombre sin
// tener que parsear nada (ver handleOutputFilesGet en server.js). El
// fallback (sin logFileName) es para el caso raro de que ninguna fila del
// CSV haya llegado a completar ni un solo /api/run (todas fallaron
// validación del lado del navegador antes de llegar al servidor) — ahí no
// hay ningún log con el que emparejar, pero el archivo se guarda igual.
function deriveRunId(logFileName, flowLike) {
  if (logFileName) return logFileName.replace(/^http\//, '').replace(/\.log$/, '');
  return `${generateFallbackStamp()}-${flowLogNameFallback(flowLike)}`;
}

// Guarda un archivo en el servidor, en la carpeta files/ (POST /api/save-output
// lo crea si no existe) — queda en una ubicación fija y predecible, accesible
// después desde "Archivos de salida" (ver loadOutputFiles) — y además dispara
// la descarga automática al navegador de quien corrió el flow. "kind" es
// solo para que el servidor sepa si además tiene que registrar el contenido
// en MariaDB (dbn_out/dbn_consulta) — no forma parte del nombre del archivo.
async function saveOutputFile(runId, variant, kind, content) {
  try {
    const res = await apiFetch('/api/save-output', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId, variant, kind, content }),
    });
    const data = await res.json();
    if (!res.ok) {
      alert(`No se pudo guardar el archivo de salida: ` + (data.error || 'error desconocido.'));
      return null;
    }
    downloadTextFile(data.fileName, content, 'text/csv');
    return data.fileName;
  } catch (err) {
    alert(`Error de red guardando el archivo de salida: ` + err.message);
    return null;
  }
}

// Anexa, al log de esa corrida, quién la corrió y qué archivos quedaron
// guardados (ver appendRunSummary en flowEngine.js) — así "Archivos de
// salida" puede mostrar esos datos sin tener que abrir el log. Si esto
// falla (ej. se cerró el navegador antes de que termine) no bloquea nada:
// el/los archivo(s) ya se guardaron bien, la corrida sigue apareciendo en
// la lista, solo sin este resumen.
async function postRunSummary(logFileName, flowName, okFileName, errorFileName, pasosOk, pasosError) {
  try {
    await apiFetch('/api/run-summary', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ logFileName, flowName, okFileName, errorFileName, pasosOk, pasosError }),
    });
  } catch (err) {
    // Ver comentario de la función.
  }
}

const profileForm = document.getElementById('profileForm');

function openProfileSection(existing) {
  profileForm.reset();
  document.getElementById('profileDialogTitle').textContent = existing ? 'Editar perfil' : 'Nuevo perfil';

  if (existing) {
    profileForm.elements.name.value = existing.name || '';
    profileForm.elements.name.readOnly = true;
    profileForm.elements.baseUrl.value = existing.baseUrl || '';
    profileForm.elements.novaBaseUrl.value = existing.novaBaseUrl || '';
    profileForm.elements.authType.value = existing.authType || 'Bearer';
    profileForm.elements.apiKeyHeaderName.value = existing.apiKeyHeaderName || '';
    profileForm.elements.tokenUrl.value = existing.tokenUrl || '';
    profileForm.elements.clientId.value = existing.clientId || '';
    profileForm.elements.clientCertPfxPath.value = existing.clientCertPfxPath || '';
    profileForm.elements.predeterminado.checked = !!existing.predeterminado;
  } else {
    profileForm.elements.name.readOnly = false;
    profileForm.elements.authType.value = 'Bearer';
  }

  showMainSection('profileSection');
}

document.getElementById('newProfileBtn').addEventListener('click', () => openProfileSection(null));

document.getElementById('editProfileBtn').addEventListener('click', () => {
  const current = state.profiles.find((p) => p.name === document.getElementById('profileSelect').value);
  if (current) openProfileSection(current);
});

document.getElementById('cancelProfileBtn').addEventListener('click', () => showMainSection('flowDetail'));
document.getElementById('closeProfileSectionBtn').addEventListener('click', () => showMainSection('flowDetail'));

document.getElementById('deleteProfileBtn').addEventListener('click', async () => {
  const name = document.getElementById('profileSelect').value;
  if (!name) return;
  if (!confirm(`¿Eliminar el perfil "${name}"?`)) return;
  await apiFetch('/api/profiles?name=' + encodeURIComponent(name), { method: 'DELETE' });
  await loadProfiles();
});

profileForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const formData = new FormData(profileForm);
  const payload = {};
  formData.forEach((value, key) => {
    payload[key] = value;
  });
  payload.predeterminado = profileForm.elements.predeterminado.checked;

  await apiFetch('/api/profiles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  showMainSection('flowDetail');
  await loadProfiles();
});

// --- Buscador de certificado (.pfx, TLS mutuo) -------------------------------
// Navega certsBaseDir en el servidor (ver /api/certs-browse) para no tener que
// tipear la ruta a mano en el diálogo de Perfil — el buscador nunca puede salir
// de esa carpeta, eso lo hace cumplir el servidor.

const certBrowserDialog = document.getElementById('certBrowserDialog');
let certBrowserCurrentRelPath = ''; // currentPath de la última respuesta, para "Subir un nivel" y para armar la ruta del próximo pedido
let certBrowserCurrentFullPath = ''; // currentFullPath de la última respuesta, para armar la ruta completa al elegir un archivo

function renderCertBrowser(data) {
  document.getElementById('certBrowserBasePath').textContent = data.basePath;
  document.getElementById('certBrowserCurrentPath').textContent = data.currentPath || '(raíz)';
  certBrowserCurrentRelPath = data.currentPath || '';
  certBrowserCurrentFullPath = data.currentFullPath;

  const list = document.getElementById('certBrowserList');
  list.innerHTML = '';
  for (const entry of data.entries) {
    const li = document.createElement('li');
    li.textContent = (entry.isDirectory ? '📁 ' : '📄 ') + entry.name;
    li.addEventListener('click', () => {
      if (entry.isDirectory) {
        const nextPath = certBrowserCurrentRelPath ? `${certBrowserCurrentRelPath}/${entry.name}` : entry.name;
        loadCertBrowserPath(nextPath);
      } else {
        const sep = certBrowserCurrentFullPath.includes('\\') ? '\\' : '/';
        profileForm.elements.clientCertPfxPath.value = certBrowserCurrentFullPath.replace(/[/\\]+$/, '') + sep + entry.name;
        certBrowserDialog.close();
      }
    });
    list.appendChild(li);
  }
  document.getElementById('certBrowserEmptyHint').style.display = data.entries.length === 0 ? '' : 'none';

  document.getElementById('certBrowserUpBtn').disabled = !certBrowserCurrentRelPath;
}

async function loadCertBrowserPath(relPath) {
  const res = await apiFetch('/api/certs-browse?path=' + encodeURIComponent(relPath));
  const data = await res.json();
  if (!res.ok) {
    alert(data.error || 'No se pudo explorar esa carpeta.');
    return;
  }
  renderCertBrowser(data);
}

function openCertBrowser() {
  loadCertBrowserPath('');
  certBrowserDialog.showModal();
}

document.getElementById('browseCertPathBtn').addEventListener('click', openCertBrowser);
document.getElementById('cancelCertBrowserBtn').addEventListener('click', () => certBrowserDialog.close());
document.getElementById('certBrowserUpBtn').addEventListener('click', () => {
  const parentPath = certBrowserCurrentRelPath.split('/').slice(0, -1).join('/');
  loadCertBrowserPath(parentPath);
});

document.getElementById('runBtn').addEventListener('click', runFlow);
document.getElementById('saveLogBtn').addEventListener('click', saveLog);
document.getElementById('csvFileInput').addEventListener('change', updateRunButtonState);

// Drag & drop del CSV: asigna el archivo soltado al input nativo vía
// DataTransfer y dispara "change" sobre él, en vez de manejar el File por
// separado — así runFlowFromCsv (que lee csvFileInput.files[0]) y
// updateRunButtonState (que mira csvFileInput.files.length) funcionan igual
// que con el selector de archivos de toda la vida, sin tocar esa lógica.
const csvDropZone = document.getElementById('csvDropZone');

// Sin esto, soltar el archivo fuera de la zona (o en cualquier lado si el
// usuario erra) hace que el navegador navegue a mostrarlo como si fuera una
// URL local.
window.addEventListener('dragover', (event) => event.preventDefault());
window.addEventListener('drop', (event) => event.preventDefault());

['dragenter', 'dragover'].forEach((eventName) => {
  csvDropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    csvDropZone.classList.add('dragover');
  });
});

csvDropZone.addEventListener('dragleave', (event) => {
  // dragleave también dispara al pasar sobre el <label>/<input> de adentro;
  // sin este chequeo la zona parpadea (se saca y se pone el resaltado) todo
  // el tiempo que el mouse se mueve arriba.
  if (!csvDropZone.contains(event.relatedTarget)) {
    csvDropZone.classList.remove('dragover');
  }
});

csvDropZone.addEventListener('drop', (event) => {
  event.preventDefault();
  csvDropZone.classList.remove('dragover');

  const file = event.dataTransfer.files && event.dataTransfer.files[0];
  if (!file) return;

  const csvFileInput = document.getElementById('csvFileInput');
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(file);
  csvFileInput.files = dataTransfer.files;
  csvFileInput.dispatchEvent(new Event('change'));
});

const parametriaForm = document.getElementById('parametriaForm');

// El botón "Probar token" prueba el perfil elegido en el <select> del header
// (profileSelect sigue visible con Parametría abierta, ya que el header queda
// afuera de <main>), por eso su estado depende de ese perfil y no de nada
// propio de este panel.
function updateTestTokenButtonState() {
  const profileName = document.getElementById('profileSelect').value;
  const profile = state.profiles.find((p) => p.name === profileName);
  const authType = (profile && profile.authType) || '';
  document.getElementById('testTokenBtn').disabled = authType.trim().toLowerCase() !== 'oauth2clientcredentials';
  document.getElementById('tokenTestResult').textContent = '';
}

async function testToken() {
  const profileName = document.getElementById('profileSelect').value;
  if (!profileName) return;

  const btn = document.getElementById('testTokenBtn');
  const resultSpan = document.getElementById('tokenTestResult');
  btn.disabled = true;
  resultSpan.className = 'muted';
  resultSpan.textContent = 'Probando...';

  try {
    const res = await apiFetch('/api/test-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileName }),
    });
    const data = await res.json();

    if (data.ok) {
      resultSpan.className = 'status-Success';
      resultSpan.textContent = `OK (${data.durationMs} ms) — token: ${data.tokenPreview}`;
    } else {
      resultSpan.className = 'status-Error';
      resultSpan.textContent = `Error: ${data.message}`;
    }
  } catch (err) {
    resultSpan.className = 'status-Error';
    resultSpan.textContent = 'Error de red: ' + err.message;
  } finally {
    btn.disabled = false;
  }
}

async function openParametriaSection() {
  parametriaForm.reset();

  const res = await apiFetch('/api/parametria');
  const data = await res.json();

  for (const [category, fields] of Object.entries(data || {})) {
    for (const [field, value] of Object.entries(fields || {})) {
      const el = parametriaForm.elements[`${category}.${field}`];
      if (el) el.value = value || '';
    }
  }

  updateTestTokenButtonState();
  showMainSection('parametriaSection');
}

document.getElementById('parametriaBtn').addEventListener('click', openParametriaSection);
document.getElementById('cancelParametriaBtn').addEventListener('click', () => showMainSection('flowDetail'));
document.getElementById('closeParametriaSectionBtn').addEventListener('click', () => showMainSection('flowDetail'));
document.getElementById('testTokenBtn').addEventListener('click', testToken);
document.getElementById('profileSelect').addEventListener('change', updateTestTokenButtonState);

async function testSybaseConnection() {
  const btn = document.getElementById('testSybaseBtn');
  const resultSpan = document.getElementById('sybaseTestResult');
  const connectionString = parametriaForm.elements['sybase.connectionString'].value;
  const usuario = parametriaForm.elements['sybase.usuario'].value;
  const password = parametriaForm.elements['sybase.password'].value;

  btn.disabled = true;
  resultSpan.className = 'muted';
  resultSpan.textContent = 'Probando...';

  try {
    const res = await apiFetch('/api/test-sybase', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionString, usuario, password }),
    });
    const data = await res.json();

    if (data.ok) {
      resultSpan.className = 'status-Success';
      resultSpan.textContent = `OK (${data.durationMs} ms)`;
    } else {
      resultSpan.className = 'status-Error';
      resultSpan.textContent = `Error: ${data.message}`;
    }
  } catch (err) {
    resultSpan.className = 'status-Error';
    resultSpan.textContent = 'Error de red: ' + err.message;
  } finally {
    btn.disabled = false;
  }
}

document.getElementById('testSybaseBtn').addEventListener('click', testSybaseConnection);

parametriaForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const formData = new FormData(parametriaForm);
  const payload = {};
  formData.forEach((value, key) => {
    const [category, field] = key.split('.');
    if (!payload[category]) payload[category] = {};
    payload[category][field] = value;
  });

  await apiFetch('/api/parametria', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  showMainSection('flowDetail');
});

// --- Administración de usuarios y configuración de Active Directory --------
// Panel solo visible para rol 'admin' (usersBtn queda oculto para los demás en
// loadMe()); el servidor igual vuelve a chequear el rol en cada request de
// /api/users y /api/security-config, así que ocultar el botón acá es solo UX.

const adConfigForm = document.getElementById('adConfigForm');
const userForm = document.getElementById('userForm');
let editingUsername = null; // null = alta de un usuario nuevo; si no, username que se está editando

async function loadAdConfig() {
  const res = await apiFetch('/api/security-config');
  if (!res.ok) return;
  const data = await res.json();
  const ad = data.ad || {};
  adConfigForm.elements.server.value = ad.server || '';
  adConfigForm.elements.port.value = ad.port || 389;
  adConfigForm.elements.useSsl.checked = !!ad.useSsl;
  adConfigForm.elements.domain.value = ad.domain || '';
}

function renderUsersTable(users) {
  const tbody = document.getElementById('usersTableBody');
  tbody.innerHTML = '';
  for (const user of users) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${escapeHtml(user.username)}</td>
      <td>${escapeHtml(user.displayName)}</td>
      <td>${escapeHtml(user.role)}</td>
      <td>${user.enabled ? 'Sí' : 'No'}</td>
      <td>
        <button type="button" class="editUserBtn">Editar</button>
        <button type="button" class="deleteUserBtn">Eliminar</button>
      </td>
    `;
    tr.querySelector('.editUserBtn').addEventListener('click', () => startEditUser(user));
    tr.querySelector('.deleteUserBtn').addEventListener('click', () => deleteUser(user.username));
    tbody.appendChild(tr);
  }
}

async function loadUsersList() {
  const res = await apiFetch('/api/users');
  if (!res.ok) return;
  const users = await res.json();
  renderUsersTable(users);
}

function startEditUser(user) {
  editingUsername = user.username;
  document.getElementById('userFormLegend').textContent = `Editando "${user.username}"`;
  userForm.elements.username.value = user.username;
  userForm.elements.username.readOnly = true;
  userForm.elements.displayName.value = user.displayName || '';
  userForm.elements.role.value = user.role;
  userForm.elements.enabled.checked = !!user.enabled;
  document.getElementById('cancelUserEditBtn').style.display = '';
}

function resetUserForm() {
  editingUsername = null;
  userForm.reset();
  userForm.elements.username.readOnly = false;
  document.getElementById('userFormLegend').textContent = 'Nuevo usuario';
  document.getElementById('cancelUserEditBtn').style.display = 'none';
  document.getElementById('userFormResult').textContent = '';
}

async function deleteUser(username) {
  if (!confirm(`¿Eliminar el acceso de "${username}" a la aplicación? (esto no toca su cuenta de Active Directory)`)) return;
  const res = await apiFetch('/api/users?username=' + encodeURIComponent(username), { method: 'DELETE' });
  const data = await res.json();
  if (!res.ok) {
    alert(data.error || 'No se pudo eliminar el usuario.');
    return;
  }
  if (editingUsername === username) resetUserForm();
  await loadUsersList();
}

async function openUsersSection() {
  resetUserForm();
  document.getElementById('adConfigSaveResult').textContent = '';
  await loadAdConfig();
  await loadUsersList();
  showMainSection('usersSection');
}

document.getElementById('usersBtn').addEventListener('click', openUsersSection);
document.getElementById('closeUsersSectionBtn').addEventListener('click', () => showMainSection('flowDetail'));
document.getElementById('cancelUserEditBtn').addEventListener('click', resetUserForm);

adConfigForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const resultSpan = document.getElementById('adConfigSaveResult');
  const payload = {
    server: adConfigForm.elements.server.value,
    port: Number(adConfigForm.elements.port.value) || 389,
    useSsl: adConfigForm.elements.useSsl.checked,
    domain: adConfigForm.elements.domain.value,
  };

  const res = await apiFetch('/api/security-config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();

  resultSpan.className = res.ok ? 'status-Success' : 'status-Error';
  resultSpan.textContent = res.ok ? 'Guardado.' : data.error || 'Error al guardar.';
});

userForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const resultSpan = document.getElementById('userFormResult');
  const payload = {
    username: userForm.elements.username.value.trim(),
    displayName: userForm.elements.displayName.value,
    role: userForm.elements.role.value,
    enabled: userForm.elements.enabled.checked,
  };

  const res = await apiFetch('/api/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();

  if (!res.ok) {
    resultSpan.className = 'status-Error';
    resultSpan.textContent = data.error || 'Error al guardar el usuario.';
    return;
  }

  resetUserForm();
  await loadUsersList();
});

// --- Archivos de salida (pfout-/pfouterror-/dbnout-/dbnouterror-... guardados en files/) -----
// Además de la descarga automática al terminar un CSV (ver saveOutputFile),
// este panel deja ver y volver a descargar cualquier archivo ya guardado en
// el servidor — útil si se cerró el navegador antes de que la descarga
// terminara, o si hace falta recuperar el de una corrida anterior.

const outputFilesSection = document.getElementById('outputFilesSection');
const outputFilesFromDate = document.getElementById('outputFilesFromDate');
const outputFilesToDate = document.getElementById('outputFilesToDate');
const outputFilesFlowFilter = document.getElementById('outputFilesFlowFilter');
let allOutputFiles = []; // última lista traída del servidor, sin filtrar — los filtros de fecha/flow se aplican en el cliente

// Las opciones del <select> salen de los flowName que trajo la última
// consulta (no una lista fija): "Archivos de salida" no se limita a los 3
// flows del Dashboard, puede haber corridas de cualquier flow con resumen
// guardado. Se preserva la selección actual si ese flow sigue entre las
// opciones nuevas (ej. al apretar "Actualizar"), para no resetear el
// filtro elegido en cada refresco.
function populateOutputFilesFlowFilter() {
  const previousValue = outputFilesFlowFilter.value;
  const flowNames = [...new Set(allOutputFiles.map((run) => run.flowName).filter(Boolean))].sort();
  outputFilesFlowFilter.innerHTML = '<option value="">Todos</option>';
  for (const flowName of flowNames) {
    const option = document.createElement('option');
    option.value = flowName;
    option.textContent = flowName;
    outputFilesFlowFilter.appendChild(option);
  }
  outputFilesFlowFilter.value = flowNames.includes(previousValue) ? previousValue : '';
}

// Requiere Desde Y Hasta completos para buscar — sin rango de fechas no se
// lista nada (ni se llama a la API), a propósito: son carpetas que pueden
// acumular muchas corridas con el tiempo.
function outputFilesDateRangeComplete() {
  return !!(outputFilesFromDate.value && outputFilesToDate.value);
}

// Una fila por CORRIDA (no por archivo suelto, ver handleOutputFilesGet en
// server.js): hora, flow, usuario y pasos ok/error (si el resumen de esa
// corrida llegó a guardarse), más los 3 botones de descarga — ok/error solo
// si ese archivo existe, el log siempre (mientras la corrida haya llegado a
// generarlo).
function renderOutputFilesTable(runs, emptyMessage) {
  const tbody = document.getElementById('outputFilesTableBody');
  tbody.innerHTML = '';
  for (const run of runs) {
    const tr = document.createElement('tr');
    const pasos =
      run.pasosOk != null || run.pasosError != null
        ? `${run.pasosOk != null ? run.pasosOk : '?'} ok / ${run.pasosError != null ? run.pasosError : '?'} error`
        : '—';
    tr.innerHTML = `
      <td>${new Date(run.mtime).toLocaleString()}</td>
      <td>${escapeHtml(run.flowName || '—')}</td>
      <td>${escapeHtml(run.username || '—')}</td>
      <td>${escapeHtml(pasos)}</td>
      <td>
        <button type="button" class="downloadRunOkBtn" ${run.okFileName ? '' : 'disabled'}>Descargar OK</button>
        <button type="button" class="downloadRunErrorBtn" ${run.errorFileName ? '' : 'disabled'}>Descargar error</button>
        <button type="button" class="downloadRunLogBtn">Descargar log</button>
      </td>
    `;
    if (run.okFileName) {
      tr.querySelector('.downloadRunOkBtn').addEventListener('click', () => downloadOutputFile(run.okFileName));
    }
    if (run.errorFileName) {
      tr.querySelector('.downloadRunErrorBtn').addEventListener('click', () => downloadOutputFile(run.errorFileName));
    }
    tr.querySelector('.downloadRunLogBtn').addEventListener('click', () => downloadHttpLog(run.logFileName));
    tbody.appendChild(tr);
  }
  const hint = document.getElementById('outputFilesEmptyHint');
  if (runs.length === 0) {
    hint.textContent = emptyMessage;
    hint.style.display = '';
  } else {
    hint.style.display = 'none';
  }
}

// Compara solo la parte de fecha (yyyy-mm-dd, hora local) de run.mtime contra
// los <input type="date"> Desde/Hasta (ambos límites inclusive) y, si hay
// uno elegido, el flow exacto del <select> — los dos filtros se aplican en
// el cliente sobre allOutputFiles, sin volver a pedirle nada al servidor.
function applyOutputFilesFilter() {
  if (!outputFilesDateRangeComplete()) {
    renderOutputFilesTable([], 'Elegí un rango de fechas (Desde y Hasta) para buscar.');
    return;
  }
  const from = outputFilesFromDate.value;
  const to = outputFilesToDate.value;
  const flowFilter = outputFilesFlowFilter.value;
  const filtered = allOutputFiles.filter((run) => {
    const runDate = formatDateOnlyLocal(new Date(run.mtime));
    if (runDate < from || runDate > to) return false;
    if (flowFilter && run.flowName !== flowFilter) return false;
    return true;
  });
  renderOutputFilesTable(filtered, 'No hay ninguna corrida para el rango de fechas y flow elegidos.');
}

function formatDateOnlyLocal(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

async function loadOutputFilesList() {
  if (!outputFilesDateRangeComplete()) {
    applyOutputFilesFilter();
    return;
  }
  const res = await apiFetch('/api/output-files');
  if (!res.ok) return;
  allOutputFiles = await res.json();
  populateOutputFilesFlowFilter();
  applyOutputFilesFilter();
}

async function downloadOutputFile(name) {
  const res = await apiFetch('/api/output-files/content?name=' + encodeURIComponent(name));
  const data = await res.json();
  if (!res.ok) {
    alert(data.error || 'No se pudo descargar el archivo.');
    return;
  }
  downloadTextFile(data.name, data.content, 'text/csv');
}

async function openOutputFilesSection() {
  // Por default Desde/Hasta quedan en el día de hoy (rango de un solo día) —
  // así se puede ver algo apenas se abre el panel, sin tener que elegir
  // fecha a mano cada vez. Sigue siendo editable: "Limpiar filtro" los deja
  // vacíos si hace falta buscar en otro rango.
  const today = formatDateOnlyLocal(new Date());
  outputFilesFromDate.value = today;
  outputFilesToDate.value = today;
  allOutputFiles = [];
  showMainSection('outputFilesSection');
  await loadOutputFilesList();
}

document.getElementById('outputFilesBtn').addEventListener('click', openOutputFilesSection);
document.getElementById('closeOutputFilesBtn').addEventListener('click', () => showMainSection('flowDetail'));
document.getElementById('refreshOutputFilesBtn').addEventListener('click', loadOutputFilesList);
document.getElementById('clearOutputFilesFilterBtn').addEventListener('click', () => {
  outputFilesFromDate.value = '';
  outputFilesToDate.value = '';
  outputFilesFlowFilter.value = '';
  allOutputFiles = [];
  applyOutputFilesFilter();
});
outputFilesFromDate.addEventListener('change', loadOutputFilesList);
outputFilesToDate.addEventListener('change', loadOutputFilesList);
outputFilesFlowFilter.addEventListener('change', applyOutputFilesFilter);

// Descarga de un log de corrida (logs/http/) — usado por el botón
// "Descargar log" de "Archivos de salida" arriba. Ya no hay una pantalla
// propia de "Logs de ejecución": quedó unificada ahí (una fila por corrida,
// con este mismo botón).
async function fetchHttpLogContent(name) {
  const res = await apiFetch('/api/http-logs/content?name=' + encodeURIComponent(name));
  const data = await res.json();
  if (!res.ok) {
    alert(data.error || 'No se pudo obtener el log.');
    return null;
  }
  return data;
}

async function downloadHttpLog(name) {
  const data = await fetchHttpLogContent(name);
  if (!data) return;
  downloadTextFile(data.name, data.content, 'text/plain');
}

// --- Dashboard ---------------------------------------------------------
// Resumen del día (o del rango elegido) de los 3 flows que mueven plata —
// ver handleDashboardGet en server.js. Mismo criterio de filtro de fechas
// que "Archivos de salida" (requiere Desde y Hasta completos), más un
// auto-refresh cada 5 minutos mientras este panel esté a la vista (ver
// showMainSection, que lo frena al navegar a cualquier otro lado).

const DASHBOARD_AUTO_REFRESH_MS = 5 * 60 * 1000;
const dashboardFromDate = document.getElementById('dashboardFromDate');
const dashboardToDate = document.getElementById('dashboardToDate');
const dashboardErrorFlowFilter = document.getElementById('dashboardErrorFlowFilter');
let dashboardAutoRefreshTimer = null;
let lastDashboardData = { porFlow: [], errores: [] };

function dashboardDateRangeComplete() {
  return !!(dashboardFromDate.value && dashboardToDate.value);
}

function renderDashboardTiles(porFlow) {
  const corridas = porFlow.reduce((sum, f) => sum + f.corridas, 0);
  const ok = porFlow.reduce((sum, f) => sum + f.ok, 0);
  const error = porFlow.reduce((sum, f) => sum + f.error, 0);
  const el = document.getElementById('dashboardSummaryTiles');
  el.innerHTML = `
    <div class="dashboard-tile">
      <div class="dashboard-tile-label">Corridas</div>
      <div class="dashboard-tile-value">${corridas}</div>
    </div>
    <div class="dashboard-tile ok">
      <div class="dashboard-tile-label">Operaciones OK</div>
      <div class="dashboard-tile-value">${ok}</div>
    </div>
    <div class="dashboard-tile error">
      <div class="dashboard-tile-label">Operaciones con error</div>
      <div class="dashboard-tile-value">${error}</div>
    </div>
  `;
}

// Un "motivo" por fila de error (ver parseErrorFileRows en server.js) —
// se agrupan y cuentan acá, por flow, para las pastillas de cada card.
function countMotivos(errores, flowName) {
  const counts = new Map();
  for (const e of errores) {
    if (e.flowName !== flowName) continue;
    const motivo = e.motivo || '(sin motivo)';
    counts.set(motivo, (counts.get(motivo) || 0) + 1);
  }
  return Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
}

function renderDashboardPorFlow(porFlow, errores) {
  const el = document.getElementById('dashboardPorFlow');
  el.innerHTML = '';
  for (const flow of porFlow) {
    const total = flow.ok + flow.error;
    const okPct = total > 0 ? Math.round((flow.ok / total) * 100) : 100;
    const motivos = countMotivos(errores, flow.flowName);
    const pills = motivos.length
      ? motivos.map(([motivo, count]) => `<span class="dashboard-motivo-pill">${escapeHtml(motivo)} (${count})</span>`).join('')
      : '<span class="muted">Sin errores</span>';
    const card = document.createElement('div');
    card.className = 'dashboard-flow-card';
    card.innerHTML = `
      <div class="dashboard-flow-card-head">
        <strong>${escapeHtml(flow.flowName)}</strong>
        <span class="muted">${flow.corridas} corrida(s) · ${flow.ok} ok / ${flow.error} error</span>
      </div>
      <div class="dashboard-flow-bar"><span style="width: ${okPct}%"></span></div>
      <div class="dashboard-motivo-pills">${pills}</div>
    `;
    el.appendChild(card);
  }
}

function applyDashboardErrorFilter() {
  const flowFilter = dashboardErrorFlowFilter.value;
  const filtered = flowFilter ? lastDashboardData.errores.filter((e) => e.flowName === flowFilter) : lastDashboardData.errores;
  const tbody = document.getElementById('dashboardErroresBody');
  tbody.innerHTML = '';
  for (const e of filtered) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${new Date(e.hora).toLocaleString()}</td>
      <td>${escapeHtml(e.flowName)}</td>
      <td style="font-family: monospace;">${escapeHtml(e.numeroComprobante || '—')}</td>
      <td style="font-family: monospace;">${escapeHtml(e.cuit || '—')}</td>
      <td><span class="dashboard-motivo-pill">${escapeHtml(e.motivo || '—')}</span></td>
      <td><button type="button" class="dashboardVerLogBtn">Descargar log</button></td>
    `;
    tr.querySelector('.dashboardVerLogBtn').addEventListener('click', () => downloadHttpLog(e.logFileName));
    tbody.appendChild(tr);
  }
  const hint = document.getElementById('dashboardErroresEmptyHint');
  hint.style.display = filtered.length === 0 ? '' : 'none';
}

function renderDashboard(data) {
  lastDashboardData = data;
  renderDashboardTiles(data.porFlow);
  renderDashboardPorFlow(data.porFlow, data.errores);
  applyDashboardErrorFilter();
}

async function loadDashboard() {
  if (!dashboardDateRangeComplete()) {
    renderDashboard({ porFlow: [], errores: [] });
    return;
  }
  const params = new URLSearchParams({ from: dashboardFromDate.value, to: dashboardToDate.value });
  const res = await apiFetch('/api/dashboard?' + params.toString());
  if (!res.ok) return;
  const data = await res.json();
  renderDashboard(data);
  document.getElementById('dashboardLastUpdated').textContent = 'Última actualización: ' + new Date().toLocaleTimeString();
}

function stopDashboardAutoRefresh() {
  if (dashboardAutoRefreshTimer) {
    clearInterval(dashboardAutoRefreshTimer);
    dashboardAutoRefreshTimer = null;
  }
}

function startDashboardAutoRefresh() {
  stopDashboardAutoRefresh();
  dashboardAutoRefreshTimer = setInterval(loadDashboard, DASHBOARD_AUTO_REFRESH_MS);
}

async function openDashboardSection() {
  const today = formatDateOnlyLocal(new Date());
  dashboardFromDate.value = today;
  dashboardToDate.value = today;
  dashboardErrorFlowFilter.value = '';
  showMainSection('dashboardSection');
  await loadDashboard();
  startDashboardAutoRefresh();
}

document.getElementById('dashboardBtn').addEventListener('click', openDashboardSection);
document.getElementById('closeDashboardBtn').addEventListener('click', () => showMainSection('flowDetail'));
document.getElementById('refreshDashboardBtn').addEventListener('click', loadDashboard);
document.getElementById('dashboardTodayBtn').addEventListener('click', () => {
  const today = formatDateOnlyLocal(new Date());
  dashboardFromDate.value = today;
  dashboardToDate.value = today;
  loadDashboard();
});
document.getElementById('clearDashboardFilterBtn').addEventListener('click', () => {
  dashboardFromDate.value = '';
  dashboardToDate.value = '';
  renderDashboard({ porFlow: [], errores: [] });
});
dashboardFromDate.addEventListener('change', loadDashboard);
dashboardToDate.addEventListener('change', loadDashboard);
dashboardErrorFlowFilter.addEventListener('change', applyDashboardErrorFilter);

// --- Conciliación con IBS (altas de Plazo Fijo) ------------------------------
// El cruce lo hace el servidor (POST /api/conciliacion/ibs, ver
// node/lib/conciliacionIbs.js); acá solo se lee el archivo y se muestra el
// resultado.

const conciliacionIbsFecha = document.getElementById('conciliacionIbsFecha');
const conciliacionIbsFile = document.getElementById('conciliacionIbsFile');
const conciliacionIbsTipoFilter = document.getElementById('conciliacionIbsTipoFilter');
const conciliacionIbsTipoOpciones = document.getElementById('conciliacionIbsTipoOpciones');
// Tipos tildados en el filtro (vacío = todos).
function conciliacionIbsTiposSeleccionados() {
  return [...conciliacionIbsTipoOpciones.querySelectorAll('input:checked')].map((i) => i.value);
}
const conciliacionIbsTipo = document.getElementById('conciliacionIbsTipo');
const conciliacionIbsHasta = document.getElementById('conciliacionIbsHasta');
let lastConciliacionIbs = null;

function formatImporte(value) {
  return Number(value || 0).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function renderConciliacionIbsTiles(tipo, resumen) {
  const tile = (label, value, cls) => `
    <div class="dashboard-tile ${cls || ''}">
      <div class="dashboard-tile-label">${escapeHtml(label)}</div>
      <div class="dashboard-tile-value">${escapeHtml(String(value))}</div>
    </div>`;
  const malo = (n) => (n > 0 ? 'error' : 'ok');
  document.getElementById('conciliacionIbsTiles').innerHTML = tipo === 'transferencias'
    ? tile('Transferencias realizadas', resumen.realizadasApicore) +
      tile('Conciliadas OK', resumen.transferenciasOk, 'ok') +
      tile('Revertidas en IBS (neto cero)', resumen.revertidasOk || 0) +
      tile('Acreditación fallida, sin débito', resumen.acreditacionFallidaSinDebito || 0) +
      tile('Con diferencias', resumen.transferenciasConDiferencias, malo(resumen.transferenciasConDiferencias)) +
      tile('Pendientes de débito (día hábil)', resumen.pendientes) +
      tile('Débito imputado en fecha posterior', resumen.debitosPosteriores || 0, 'ok') +
      tile('Con débito pendiente en IBS', resumen.debitosPendientesIbs, resumen.debitosPendientesIbs > 0 ? 'warn' : 'ok') +
      tile('Pendientes con saldo', resumen.debitosPendientesConSaldo || 0, resumen.debitosPendientesConSaldo > 0 ? 'warn' : 'ok') +
      tile('Pendientes sin saldo', resumen.debitosPendientesSinSaldo || 0, resumen.debitosPendientesSinSaldo > 0 ? 'warn' : 'ok') +
      tile('Débitos solo en IBS', resumen.soloEnIbs, malo(resumen.soloEnIbs)) +
      tile('Rechazadas en ApiCore', resumen.rechazadosApicore) +
      tile('Rechazadas que figuran en IBS', resumen.rechazadosEnIbs, malo(resumen.rechazadosEnIbs))
    : tipo === 'pagos'
    ? tile('PF que vencían (circuito 0)', resumen.vencenCircuito0) +
      tile('Pagados en ApiCore', resumen.pagadosApicore) +
      tile('Pagos conciliados OK', resumen.pagosOk, 'ok') +
      tile('Pagos con diferencias', resumen.pagosConDiferencias, malo(resumen.pagosConDiferencias)) +
      tile('Pagados en IBS sin marcar en ApiCore', resumen.pagadosEnIbsNoApicore, malo(resumen.pagadosEnIbsNoApicore)) +
      tile('Movimientos solo en IBS', resumen.soloEnIbs, malo(resumen.soloEnIbs)) +
      tile('Sin pagar (pendientes)', resumen.pendientes) +
      tile('Rechazados en ApiCore', resumen.rechazadosApicore) +
      tile('Rechazados que figuran en IBS', resumen.rechazadosEnIbs, malo(resumen.rechazadosEnIbs))
    : tile('Altas en ApiCore', resumen.altasApicore) +
      tile('Movimientos en IBS', resumen.movimientosIbs) +
      tile('Altas conciliadas OK', resumen.altasOk, 'ok') +
      tile('Altas con diferencias', resumen.altasConDiferencias, malo(resumen.altasConDiferencias)) +
      tile('Movimientos solo en IBS', resumen.soloEnIbs, malo(resumen.soloEnIbs)) +
      tile('Rechazadas en ApiCore', resumen.rechazadosApicore) +
      tile('Rechazadas que figuran en IBS', resumen.rechazadosEnIbs, malo(resumen.rechazadosEnIbs));
}

function renderConciliacionIbsTotales(totales) {
  const tbody = document.querySelector('#conciliacionIbsTotales tbody');
  tbody.innerHTML = '';
  for (const t of totales) {
    const difImporte = Math.round((t.ibs.importe - t.apicore.importe) * 100) / 100;
    const difCantidad = t.ibs.cantidad - t.apicore.cantidad;
    const cuadra = difImporte === 0 && difCantidad === 0;
    const simbolo = /^Dólares/.test(t.concepto) ? 'USD' : '$';
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${escapeHtml(t.concepto)}</td>
      <td class="num">${t.apicore.cantidad} · ${simbolo} ${formatImporte(t.apicore.importe)}</td>
      <td class="num">${t.ibs.cantidad} · ${simbolo} ${formatImporte(t.ibs.importe)}</td>
      <td class="num">${cuadra ? '—' : `${difCantidad > 0 ? '+' : ''}${difCantidad} · ${simbolo} ${formatImporte(difImporte)}`}</td>
      <td class="${cuadra ? 'conciliacion-check-ok' : 'conciliacion-check-error'}">${cuadra ? '✓' : '✗'}</td>
    `;
    tbody.appendChild(tr);
  }
}

// "2026-11-12" o "2026-11-12 10:30:00" -> "12/11/2026"
function fechaDMYCorta(valor) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(valor || ''));
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(valor || '');
}

function applyConciliacionIbsFilter() {
  if (!lastConciliacionIbs) return;
  const tiposSel = conciliacionIbsTiposSeleccionados();
  document.getElementById('conciliacionIbsTipoResumen').textContent = tiposSel.length === 0 ? 'Todos' : tiposSel.length === 1 ? tiposSel[0] : `${tiposSel.length} seleccionados`;
  const filas = (tiposSel.length ? lastConciliacionIbs.diferencias.filter((d) => tiposSel.includes(d.tipo)) : lastConciliacionIbs.diferencias.slice())
    .sort((a, b) => String(a.tipo).localeCompare(String(b.tipo), 'es'));
  const tbody = document.querySelector('#conciliacionIbsDiferencias tbody');
  tbody.innerHTML = '';
  for (const d of filas) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td><span class="dashboard-motivo-pill${/pendiente/i.test(d.tipo) ? ' warn' : ''}">${escapeHtml(d.tipo)}</span></td>
      <td class="mono">${escapeHtml(fechaDMYCorta(d.fecha) || '—')}</td>
      <td class="mono">${escapeHtml(d.numeroComprobante || '—')}</td>
      <td class="mono operacion">${escapeHtml(d.operacion || '—')}</td>
      <td>${escapeHtml(d.circuito || '—')}</td>
      <td class="mono">${escapeHtml(d.cuit || '—')}</td>
      <td class="titular">${escapeHtml(d.apellidoNombre || '—')}</td>
      <td class="mono">${escapeHtml(d.cajaAhorro || '—')}</td>
      <td class="num">${d.moneda === 'USD' ? 'USD' : '$'} ${formatImporte(d.importe)}</td>
      <td class="detalle">${escapeHtml(d.detalle)}</td>
    `;
    tbody.appendChild(tr);
  }
  const sinDiferencias = lastConciliacionIbs.diferencias.length === 0;
  document.getElementById('conciliacionIbsSinDiferencias').style.display = sinDiferencias ? '' : 'none';
  document.getElementById('conciliacionIbsDiferencias').style.display = sinDiferencias ? 'none' : '';
}

const CONCILIACION_RECHAZADO_ESTADOS = {
  'no-figura': { texto: 'No figura ✓', clase: 'conciliacion-check-ok' },
  figura: { texto: 'Figura en IBS ✗', clase: 'conciliacion-check-error' },
  revertida: { texto: 'Debitada y revertida', clase: '' },
  reintentada: { texto: 'Reintentada y realizada', clase: '' },
};

// Lo que ApiCore rechazó y que, si está todo bien, no figura en IBS.
function renderConciliacionIbsRechazados(data) {
  const box = document.getElementById('conciliacionIbsRechazadosBox');
  const rechazados = data.rechazados || [];
  if (rechazados.length === 0) {
    box.style.display = 'none';
    return;
  }
  const r = data.resumen;
  const esTransferencias = data.tipo === 'transferencias';
  const cosa = data.tipo === 'altas' ? 'alta(s)' : data.tipo === 'pagos' ? 'pago(s)' : 'transferencia(s)';
  document.getElementById('conciliacionIbsRechazadosTitulo').textContent = 'Rechazados en ApiCore';
  const partes = [`${rechazados.length} ${cosa} rechazada(s) por ApiCore`];
  if (r.rechazadosEnIbs > 0) partes.push(`${r.rechazadosEnIbs} figuran en IBS (diferencia)`);
  if (r.rechazadosRevertidos > 0) partes.push(`${r.rechazadosRevertidos} IBS las debitó y las revirtió`);
  if (r.rechazadosReintentados > 0) partes.push(`${r.rechazadosReintentados} se reintentaron y quedaron realizadas`);
  document.getElementById('conciliacionIbsRechazadosTexto').textContent =
    partes.join(' · ') + (r.rechazadosEnIbs === 0 ? '. Ninguna tiene movimientos pendientes en IBS.' : '.') +
    (esTransferencias ? ' Incluye las que nunca llegaron a la base (CBU inválido, error de comunicación).' : '');
  const orden = { figura: 0, revertida: 1, reintentada: 2, 'no-figura': 3 };
  const filas = [...rechazados].sort((a, b) => (orden[a.estado] - orden[b.estado]) || String(a.fecha).localeCompare(String(b.fecha)));
  const tbody = document.querySelector('#conciliacionIbsRechazados tbody');
  tbody.innerHTML = '';
  // Los que figuran en IBS van primero; con muchos rechazados se muestran los primeros.
  const LIMITE_FILAS = 200;
  if (filas.length > LIMITE_FILAS) {
    document.getElementById('conciliacionIbsRechazadosTexto').textContent += ` Se muestran los primeros ${LIMITE_FILAS} (primero los que figuran en IBS).`;
  }
  for (const f of filas.slice(0, LIMITE_FILAS)) {
    const estado = CONCILIACION_RECHAZADO_ESTADOS[f.estado] || { texto: f.estado, clase: '' };
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td class="${estado.clase}" title="${escapeHtml(f.detalle || '')}">${escapeHtml(estado.texto)}</td>
      <td class="mono">${escapeHtml(String(f.fecha || '—').slice(0, 19))}</td>
      <td class="mono">${escapeHtml(f.numeroComprobante || '—')}</td>
      <td class="mono">${escapeHtml(f.cuit || '—')}</td>
      <td class="titular">${escapeHtml(f.apellidoNombre || '—')}</td>
      <td class="num">${f.moneda === 'USD' ? 'USD' : '$'} ${formatImporte(f.importe)}</td>
      <td class="detalle">${escapeHtml(f.motivo || '—')}${f.intentos > 1 ? ` (${f.intentos} intentos)` : ''}</td>
    `;
    tbody.appendChild(tr);
  }
  box.style.display = '';
}

// Transferencias realizadas que no se debitan y está bien (no son diferencia): las
// debitadas y revertidas en IBS y las de acreditación fallida sin débito. Se listan
// para que "realizadas" cierre con "conciliadas OK". La caja se arma acá (no en el
// index.html) para no depender de que el index.html publicado esté actualizado.
function renderConciliacionIbsSinDebito(data, despuesDe) {
  let box = document.getElementById('conciliacionIbsSinDebitoBox');
  if (!box) {
    box = document.createElement('div');
    box.id = 'conciliacionIbsSinDebitoBox';
    box.innerHTML = `<h3>Transferencias realizadas sin débito en IBS (informativo)</h3><p class="muted"></p>
      <div class="conciliacion-table-wrap"><table><thead><tr><th>Fecha</th><th>Comprobante</th><th>DEBIN</th><th>CUIT</th><th>Titular</th><th>Importe</th><th>Motivo</th><th>Detalle</th></tr></thead><tbody></tbody></table></div>`;
    despuesDe.insertAdjacentElement('afterend', box);
  }
  const filas = data.tipo === 'transferencias' ? data.sinDebitoCoherentes || [] : [];
  if (filas.length === 0) {
    box.style.display = 'none';
    return;
  }
  box.querySelector('p').textContent = `${filas.length} transferencia(s) realizada(s) en ApiCore que no tienen débito vigente en IBS y está bien: no son diferencia.`;
  box.querySelector('tbody').innerHTML = filas.map((f) => `<tr>
      <td>${escapeHtml(fechaDMYCorta(f.fecha))}</td>
      <td class="mono">${escapeHtml(f.numeroComprobante || '—')}</td>
      <td class="mono operacion">${escapeHtml(f.operacion || '—')}</td>
      <td class="mono">${escapeHtml(f.cuit || '—')}</td>
      <td class="titular">${escapeHtml(f.apellidoNombre || '—')}</td>
      <td class="num">${f.moneda === 'USD' ? 'USD' : '$'} ${formatImporte(f.importe)}</td>
      <td>${escapeHtml(f.motivo || '—')}</td>
      <td class="detalle">${escapeHtml(f.detalle || '')}</td></tr>`).join('');
  box.style.display = '';
}

function renderConciliacionIbs(data) {
  lastConciliacionIbs = data;
  const esPagos = data.tipo === 'pagos';
  const esTransferencias = data.tipo === 'transferencias';
  const r = data.resumen;
  const conDiferencias = data.diferencias.length > 0;

  const estado = document.getElementById('conciliacionIbsEstado');
  estado.className = 'conciliacion-estado ' + (conDiferencias ? 'error' : 'ok');
  let texto;
  if (esTransferencias) {
    // Semáforo: el peor indicador. Rojo: diferencias que no son débitos pendientes,
    // débitos solo en IBS, rechazadas que figuran en IBS o totales que no coinciden.
    // Amarillo: solo débitos pendientes en IBS. Verde: nada de lo anterior.
    const esPend = (d) => /pendiente/i.test(d.tipo);
    const rojas = data.diferencias.filter((d) => !esPend(d));
    const amarillas = data.diferencias.filter(esPend);
    const totalesDistintos = (data.totales || []).filter((t) => t.apicore.cantidad !== t.ibs.cantidad || Math.round(t.apicore.importe * 100) !== Math.round(t.ibs.importe * 100));
    const motivosRojos = [];
    if (rojas.length) motivosRojos.push(`${new Set(rojas.map((d) => d.numeroComprobante)).size} transferencia(s) con diferencias`);
    if (r.soloEnIbs) motivosRojos.push(`${r.soloEnIbs} débito(s) solo en IBS`);
    if (r.rechazadosEnIbs) motivosRojos.push(`${r.rechazadosEnIbs} rechazada(s) que figuran en IBS`);
    if (totalesDistintos.length) motivosRojos.push(`los totales de ApiCore e IBS no coinciden en ${totalesDistintos.map((t) => t.concepto).join(', ')}`);
    const motivosAmarillos = [];
    if (amarillas.length || r.debitosPendientesIbs) motivosAmarillos.push(`${new Set(amarillas.map((d) => d.numeroComprobante)).size || r.debitosPendientesIbs} transferencia(s) con débito pendiente en IBS`);
    estado.className = 'conciliacion-estado ' + (motivosRojos.length ? 'error' : motivosAmarillos.length ? 'warn' : 'ok');
    texto = motivosRojos.length || motivosAmarillos.length
      ? `Hay diferencias: ${[...motivosRojos, ...motivosAmarillos].join('; ')} (de ${r.realizadasApicore} realizadas).`
      : `Concilia: de las ${r.realizadasApicore} transferencias realizadas del ${data.fecha} al ${data.hasta}, ${r.transferenciasOk} están debitadas en IBS` +
        `${r.debitosPosteriores ? ` (${r.debitosPosteriores} en fecha posterior)` : ''}` +
        `${r.pendientes ? `, ${r.pendientes} pendiente(s) de su día hábil` : ''}` +
        `${r.revertidasOk ? `, ${r.revertidasOk} debitada(s) y revertida(s) en IBS` : ''}` +
        `${r.acreditacionFallidaSinDebito ? `, ${r.acreditacionFallidaSinDebito} con la acreditación fallida y sin débito` : ''}` +
        '; no hay débitos de más y los totales coinciden.';
  } else if (esPagos) {
    texto = conDiferencias
      ? `Hay diferencias: ${r.pagosConDiferencias} pago(s) de ApiCore con diferencias, ${r.pagadosEnIbsNoApicore} pago(s) que IBS tiene y ApiCore no marcó como pagados, y ${r.soloEnIbs} movimiento(s) de IBS sin su plazo fijo en ApiCore.`
      : `Concilia: los ${r.pagadosApicore} plazos fijos pagados por ApiCore están en IBS con la misma cuenta e importe, y IBS no tiene ningún otro pago.`;
  } else {
    texto = conDiferencias
      ? `Hay diferencias: ${r.altasConDiferencias} alta(s) de ApiCore con diferencias y ${r.soloEnIbs} movimiento(s) de IBS sin su alta en ApiCore.`
      : `Concilia: las ${r.altasApicore} altas de ApiCore (${r.altasCircuito0} de circuito 0, ${r.altasCircuito1} de circuito 1) están en IBS con la misma cuenta e importe.`;
  }
  estado.textContent = texto + (data.origen ? ` (IBS: ${data.origen})` : '');

  const aviso = document.getElementById('conciliacionIbsAviso');
  const avisos = [];
  if (esTransferencias && r.realizadasApicore + r.rechazadasApicore === 0) {
    avisos.push('ApiCore no tiene transferencias ejecutadas en ese rango de fechas.');
  }
  for (const a of data.avisos || []) avisos.push(a);
  if (esPagos && r.vencenCircuito0 + r.vencenCircuito1 === 0) {
    avisos.push('ApiCore no tiene plazos fijos que venzan en esa fecha: para pagos la fecha es la de proceso bancaria (la del vencimiento).');
  }
  if (!esPagos && !esTransferencias && r.altasApicore === 0) avisos.push('ApiCore no tiene altas registradas en esa fecha: revisá que la fecha elegida sea la del extracto.');
  if (r.filasOtraFecha > 0) avisos.push(`Se ignoraron ${r.filasOtraFecha} movimiento(s) del extracto con una fecha distinta a la elegida.`);
  aviso.textContent = avisos.join(' ');
  aviso.style.display = avisos.length ? '' : 'none';

  renderConciliacionIbsTiles(data.tipo, r);
  renderConciliacionIbsTotales(data.totales);

  const tipos = [...new Set(data.diferencias.map((d) => d.tipo))].sort();
  conciliacionIbsTipoOpciones.innerHTML = '';
  for (const tipo of tipos) {
    const count = data.diferencias.filter((d) => d.tipo === tipo).length;
    const label = document.createElement('label');
    label.className = 'multi-filter-option';
    label.innerHTML = `<input type="checkbox" value="${escapeHtml(tipo)}"> ${escapeHtml(tipo)} (${count})`;
    conciliacionIbsTipoOpciones.appendChild(label);
  }
  applyConciliacionIbsFilter();

  const pendientes = data.pendientes || [];
  const pendientesBox = document.getElementById('conciliacionIbsPendientesBox');
  if ((esPagos || esTransferencias) && pendientes.length > 0) {
    document.getElementById('conciliacionIbsPendientesTitulo').textContent = esTransferencias
      ? 'Transferencias realizadas que todavía no vencen para su débito (informativo)'
      : 'Plazos fijos que vencían ese día y no se pagaron (informativo)';
    document.getElementById('conciliacionIbsPendientesTexto').textContent = esTransferencias
      ? `${pendientes.length} transferencia(s) realizada(s) todavía sin débito en IBS, pero su día hábil de débito no pasó: no es una diferencia. Si mañana siguen sin débito, van a figurar como diferencia.`
      : `${pendientes.length} plazo(s) fijo(s) de circuito 0 por $ ${formatImporte(r.pendientesImporte)} vencían ese día y no figuran como pagados en ApiCore ` +
        '(y IBS tampoco tiene su pago): no es una diferencia, pero siguen sin pagarse.';
    const tbody = document.querySelector('#conciliacionIbsPendientes tbody');
    tbody.innerHTML = '';
    for (const p of pendientes) {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td class="mono">${escapeHtml(p.numeroComprobante || '—')}</td>
        <td class="mono operacion">${escapeHtml(p.operacion || '—')}</td>
        <td class="mono">${escapeHtml(p.cuit || '—')}</td>
        <td class="titular">${escapeHtml(p.apellidoNombre || '—')}</td>
        <td class="mono">${escapeHtml(p.cajaAhorro || '—')}</td>
        <td class="num">${p.moneda === 'USD' ? 'USD' : '$'} ${formatImporte(p.importe)}</td>
      `;
      tbody.appendChild(tr);
    }
    pendientesBox.style.display = '';
  } else {
    pendientesBox.style.display = 'none';
  }

  renderConciliacionIbsSinDebito(data, pendientesBox);
  renderConciliacionIbsRechazados(data);

  const otrosBox = document.getElementById('conciliacionIbsOtrosCanalesBox');
  if (esTransferencias && r.debitosOtrasFechas > 0) {
    document.getElementById('conciliacionIbsOtrosCanalesTitulo').textContent = 'Débitos de transferencias de otras fechas (informativo)';
    document.getElementById('conciliacionIbsOtrosCanalesTexto').textContent =
      `${r.debitosOtrasFechas} débito(s) de IBS en este período corresponden a transferencias hechas fuera del rango elegido ` +
      `(ya figuran realizadas en ApiCore, por ejemplo las de un fin de semana o feriado anterior): no son diferencias.`;
    otrosBox.style.display = '';
  } else if (esPagos && r.otrosCanales > 0) {
    document.getElementById('conciliacionIbsOtrosCanalesTitulo').textContent = 'Vencimientos de plazos fijos de otros canales (informativo)';
    document.getElementById('conciliacionIbsOtrosCanalesTexto').textContent =
      `${r.otrosCanales} vencimiento(s) de plazos fijos por $ ${formatImporte(r.otrosCanalesImporte)} acreditados en IBS ese día que no son de ApiCore: ` +
      'no se concilian acá.';
    otrosBox.style.display = '';
  } else if (r.otrosCanales > 0) {
    document.getElementById('conciliacionIbsOtrosCanalesTitulo').textContent = 'Altas de PF de otros canales (informativo)';
    const cuentas = [...new Set(data.otrosCanales.map((o) => o.cuecod))].join(', ');
    document.getElementById('conciliacionIbsOtrosCanalesTexto').textContent =
      `${r.otrosCanales} alta(s) de PF por $ ${formatImporte(r.otrosCanalesImporte)} debitadas de Cuenta Corriente (${cuentas}): ` +
      'ApiCore no da de alta PF desde una Cuenta Corriente, así que no se concilian acá.';
    otrosBox.style.display = '';
  } else {
    otrosBox.style.display = 'none';
  }

  document.getElementById('conciliacionIbsResultado').style.display = '';
  document.getElementById('conciliacionIbsDownloadBtn').disabled = !conDiferencias;

  // Transferencias "Sin estado de acreditación": botón para consultar el estado de todas.
  const sinEstado = conciliacionIbsSinEstado(data);
  const consultarBtn = document.getElementById('conciliacionIbsConsultarEstadosBtn');
  // La consulta de estados ejecuta el flow "Consulta DEBIN": no para el rol 'conciliador'.
  consultarBtn.style.display = data.tipo === 'transferencias' && sinEstado.length > 0 && !soloConciliaciones() ? '' : 'none';
  consultarBtn.disabled = false;
  consultarBtn.textContent = `Consultar estado de ${sinEstado.length} sin estado`;
}

// Ids de DEBIN (únicos) de las diferencias "Sin estado de acreditación".
function conciliacionIbsSinEstado(data) {
  const ids = (data.diferencias || [])
    .filter((d) => d.tipo === 'Sin estado de acreditación' && String(d.operacion || '').trim())
    .map((d) => String(d.operacion).trim());
  return [...new Set(ids)];
}

// Consulta masiva del estado de los DEBIN sin estado: cada consulta guarda el
// estado en dbn_consulta (/api/dbn-consulta-estado, mismo camino que la
// consulta manual) y al final se vuelve a conciliar.
async function consultarEstadosSinEstado() {
  if (!lastConciliacionIbs) return;
  const ids = conciliacionIbsSinEstado(lastConciliacionIbs);
  if (ids.length === 0) return;
  const btn = document.getElementById('conciliacionIbsConsultarEstadosBtn');
  btn.disabled = true;
  let guardadas = 0;
  let sinResultado = 0;
  let logFileName = null;
  for (let i = 0; i < ids.length; i++) {
    btn.textContent = `Consultando estados (${i + 1} de ${ids.length})...`;
    try {
      const entries = await runFlowByName(DEBIN_CONSULTAR_FLOW_NAME, { idOperacion: ids[i] }, logFileName);
      logFileName = entries.runLogFileName || logFileName;
      const lastEntry = entries[entries.length - 1];
      if (!lastEntry || lastEntry.status !== 'Success' || !lastEntry.responseSummary) {
        sinResultado++;
        continue;
      }
      const campos = extractDebinConsultaFields(JSON.parse(lastEntry.responseSummary));
      if (!campos.estadoCodigo) {
        sinResultado++;
        continue;
      }
      const res = await apiFetch('/api/dbn-consulta-estado', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idOperacion: ids[i], campos }),
      });
      const data = await res.json();
      if (res.ok && data.actualizadas > 0) guardadas++;
      else sinResultado++;
    } catch (err) {
      sinResultado++;
    }
  }
  btn.textContent = 'Reconciliando...';
  await runConciliacionIbs(lastConciliacionIbs.origen === 'archivo' && conciliacionIbsFile.files[0] ? true : false);
  alert(`Estados consultados: ${guardadas} guardado(s)` + (sinResultado ? `, ${sinResultado} sin estado en la consulta` : '') + '.');
}

// conArchivo = false: el servidor consulta los movimientos directo en IBS
// (Sybase); true: usa el extracto CSV elegido en el input.
async function runConciliacionIbs(conArchivo) {
  if (!conciliacionIbsFecha.value) {
    alert('Elegí la fecha a conciliar.');
    return;
  }
  const file = conciliacionIbsFile.files[0];
  if (conArchivo && !file) {
    alert('Elegí el archivo del extracto de IBS.');
    return;
  }
  const buttons = [document.getElementById('conciliacionIbsRunBtn'), document.getElementById('conciliacionIbsFileBtn')];
  for (const b of buttons) b.disabled = true;
  try {
    const body = { fecha: conciliacionIbsFecha.value, tipo: conciliacionIbsTipo.value };
    if (conciliacionIbsTipo.value === 'transferencias') body.hasta = conciliacionIbsHasta.value || conciliacionIbsFecha.value;
    if (conArchivo) body.contenido = await file.text();
    const res = await apiFetch('/api/conciliacion/ibs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data.error || 'No se pudo conciliar.');
      return;
    }
    renderConciliacionIbs(data);
  } finally {
    for (const b of buttons) b.disabled = false;
  }
}

function downloadConciliacionIbsDiferencias() {
  if (!lastConciliacionIbs) return;
  const headers = ['tipo', 'numeroComprobante', 'operacion', 'circuito', 'cuit', 'apellidoNombre', 'cajaAhorro', 'importe', 'moneda', 'fecha', 'detalle'];
  const lines = [csvExcelLine(headers)];
  for (const d of lastConciliacionIbs.diferencias.slice().sort((x, y) => String(x.tipo).localeCompare(String(y.tipo), 'es'))) {
    lines.push(csvExcelLine(headers.map((h) => (h === 'fecha' ? fechaDMYCorta(d[h]) : h === 'importe' && typeof d[h] === 'number' ? d[h].toFixed(2).replace('.', ',') : d[h]))));
  }
  downloadCsvExcel(`conciliacion-ibs-${lastConciliacionIbs.tipo === 'pagos' ? 'pagos-pf' : lastConciliacionIbs.tipo === 'transferencias' ? 'transferencias' : 'altas-pf'}-${lastConciliacionIbs.fecha}${lastConciliacionIbs.hasta && lastConciliacionIbs.hasta !== lastConciliacionIbs.fecha ? '-a-' + lastConciliacionIbs.hasta : ''}-diferencias.csv`, lines);
}

const CONCILIACION_IBS_DESCRIPCIONES = {
  altas:
    'Cruza las altas de Plazo Fijo registradas en ApiCore ese día contra los movimientos de IBS. Circuito 0: débito en ' +
    'Cuenta Corriente (25020) y crédito en Caja de Ahorro (25021) por número de comprobante, y alta del PF (152) por ' +
    'número de operación. Circuito 1: solo el 152.',
  pagos:
    'Cruza los plazos fijos que vencían en la fecha de proceso elegida contra los pagos en IBS: débito en la Caja de ' +
    'Ahorro y crédito en la Cuenta Corriente (transacciones y cuenta de Parametría), por número de comprobante. Detecta ' +
    'pagos que IBS tiene y ApiCore no marcó como pagados (por ejemplo, una corrida cortada) y pagos a medias. Si el ' +
    'extracto trae los créditos de vencimiento (código 1200), también verifica que IBS haya acreditado cada plazo fijo ' +
    'por su importe neto.',
  transferencias:
    'Cruza las transferencias DEBIN realizadas en ApiCore entre las fechas elegidas contra los débitos de IBS en la Caja de ' +
    'Ahorro del cliente (28600 si es a su propia cuenta, 28601 si es a terceros), por comprobante, importe, moneda y cuenta. ' +
    'IBS pasa los fines de semana y feriados al próximo día hábil (calendario en Parametría). Detecta transferencias sin ' +
    'débito, enviadas más de una vez, con acreditación fallida sin reversa y débitos sin transferencia.',
};

function updateConciliacionIbsTipo() {
  const tipo = conciliacionIbsTipo.value;
  document.getElementById('conciliacionIbsDescripcion').textContent =
    CONCILIACION_IBS_DESCRIPCIONES[tipo] +
    ' "Conciliar contra IBS" consulta los movimientos directo en Sybase (sin contra-asientos); también se puede subir un ' +
    'extracto con las columnas sistcod, moncod, cuecod, Fecha_Mov, comnro, movcod, signo, accimp, Importe.';
  document.getElementById('conciliacionIbsFechaLabel').textContent =
    tipo === 'pagos' ? 'Fecha de proceso (vencimiento)' : tipo === 'transferencias' ? 'Desde' : 'Fecha';
  document.getElementById('conciliacionIbsHastaLabel').style.display = tipo === 'transferencias' ? '' : 'none';
  if (tipo === 'transferencias' && !conciliacionIbsHasta.value) conciliacionIbsHasta.value = conciliacionIbsFecha.value;
  document.getElementById('conciliacionIbsColCirc').textContent = tipo === 'transferencias' ? 'Destinatario' : 'Circ.';
  // El resultado en pantalla es del otro tipo: se oculta para no mezclarlos.
  lastConciliacionIbs = null;
  document.getElementById('conciliacionIbsResultado').style.display = 'none';
  document.getElementById('conciliacionIbsDownloadBtn').disabled = true;
}

function openConciliacionIbsSection() {
  if (!conciliacionIbsFecha.value) conciliacionIbsFecha.value = formatDateOnlyLocal(new Date());
  updateConciliacionIbsTipo();
  showMainSection('conciliacionIbsSection');
}

conciliacionIbsTipo.addEventListener('change', updateConciliacionIbsTipo);
document.getElementById('conciliacionIbsBtn').addEventListener('click', openConciliacionIbsSection);
document.getElementById('closeConciliacionIbsBtn').addEventListener('click', () => showMainSection('flowDetail'));
document.getElementById('conciliacionIbsRunBtn').addEventListener('click', () => runConciliacionIbs(false));
document.getElementById('conciliacionIbsFileBtn').addEventListener('click', () => runConciliacionIbs(true));
document.getElementById('conciliacionIbsDownloadBtn').addEventListener('click', downloadConciliacionIbsDiferencias);
document.getElementById('dbnConsultaDiaBtn').addEventListener('click', generarDbnConsultaDia);
document.getElementById('conciliacionIbsConsultarEstadosBtn').addEventListener('click', consultarEstadosSinEstado);
conciliacionIbsTipoOpciones.addEventListener('change', applyConciliacionIbsFilter);
document.getElementById('conciliacionIbsTipoTodos').addEventListener('click', () => {
  for (const i of conciliacionIbsTipoOpciones.querySelectorAll('input')) i.checked = false;
  applyConciliacionIbsFilter();
});

// --- Login / logout ---------------------------------------------------------

const loginForm = document.getElementById('loginForm');

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const errorEl = document.getElementById('loginError');
  const btn = document.getElementById('loginSubmitBtn');
  const username = loginForm.elements.username.value.trim();
  const password = loginForm.elements.password.value;

  errorEl.style.display = 'none';
  btn.disabled = true;
  try {
    await login(username, password);
    await startApp();
    loginForm.reset();
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.style.display = '';
  } finally {
    btn.disabled = false;
  }
});

document.getElementById('logoutBtn').addEventListener('click', logout);

// --- Menú desplegable del header --------------------------------------------
// Se abre con un click en "Menú ▾" y se cierra con un click afuera o con
// Escape. No se cierra solo al hacer click en un item: algunos (ej. "Probar
// token") necesitan que el usuario siga viendo el resultado al lado del botón.
const mainMenuBtn = document.getElementById('mainMenuBtn');
const mainMenuList = document.getElementById('mainMenuList');

function closeMainMenu() {
  mainMenuList.style.display = 'none';
  mainMenuBtn.setAttribute('aria-expanded', 'false');
}

function toggleMainMenu() {
  const isOpen = mainMenuList.style.display !== 'none';
  mainMenuList.style.display = isOpen ? 'none' : '';
  mainMenuBtn.setAttribute('aria-expanded', String(!isOpen));
}

mainMenuBtn.addEventListener('click', (event) => {
  event.stopPropagation();
  toggleMainMenu();
});

document.addEventListener('click', (event) => {
  if (!document.getElementById('mainMenu').contains(event.target)) closeMainMenu();
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeMainMenu();
});

async function startApp() {
  await loadMe();
  showAppShell();
  if (soloConciliaciones()) {
    document.getElementById('tccBtn').click();
    return;
  }
  if (state.currentUser.canManageProfiles) await loadProfiles();
  else state.profiles = [];
  await loadFlows();
  await retomarCorridas();
}

(async function init() {
  if (!state.token) {
    showLoginScreen();
    return;
  }
  try {
    await startApp();
  } catch (err) {
    // El token guardado ya no sirve (servidor reiniciado, sesión vencida, etc.)
    clearSession();
    showLoginScreen();
  }
})();
