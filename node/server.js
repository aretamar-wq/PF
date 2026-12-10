#!/usr/bin/env node
'use strict';

// ApiCore — backend Node.js (alternativa a server.ps1/PowerShell,
// pensada para deployments Linux que prefieren no instalar pwsh). Sirve la
// MISMA wwwroot/ y expone exactamente las mismas rutas /api/* con el mismo
// contrato JSON que server.ps1 — el frontend (wwwroot/app.js) no sabe ni le
// importa cuál de los dos backends tiene enfrente. Comparte Flows/ con
// server.ps1, pero usuarios/roles, perfiles, parametría y el registro
// antiduplicado viven en MariaDB (ver "Base de datos (MariaDB)" en el
// README) — ya NO son los mismos *.local.json que lee/escribe server.ps1.
//
// Requiere Node.js 18+ (usa fetch global). Ver README.md > "Instalación en
// Linux" para el paso a paso de deployment.

const http = require('http');
const fs = require('fs');
const path = require('path');

const profileStore = require('./lib/profileStore');
const parametriaStore = require('./lib/parametriaStore');
const flowStore = require('./lib/flowStore');
const flowEngine = require('./lib/flowEngine');
const securityStore = require('./lib/securityStore');
const processedOperationsStore = require('./lib/processedOperationsStore');
const debinOutputStore = require('./lib/debinOutputStore');
const conciliacionIbs = require('./lib/conciliacionIbs');
const saldosCuentas = require('./lib/saldosCuentas');
const informePendientes = require('./lib/informePendientes');
const sybaseClient = require('./lib/sybaseClient');
const sistemasAbiertos = require('./lib/sistemasAbiertos');
const pfDebitosPendientes = require('./lib/pfDebitosPendientes');
const corridaCsv = require('./lib/corridaCsv');
const ajusteConciliacion = require('./lib/ajusteConciliacion');
const ajustesConciliacionStore = require('./lib/ajustesConciliacionStore');
const mariadb = require('./lib/mariadbClient');
const crypto = require('crypto');
const transfCaCc = require('./lib/transfCaCc/servicio');
const { generarReporte: generarReporteCaCc } = require('./lib/transfCaCc/reporte');
// Última conciliación CA -> CC de cada usuario (en memoria), para el reporte PDF.
const transfCaCcUltima = new Map();
const fx = require('./lib/fx/servicio');
const { generarReporte: generarReporteFx } = require('./lib/fx/reporte');
// Última conciliación FX de cada usuario (en memoria), para el reporte PDF.
const fxUltima = new Map();
const { convertDMYToISO, formatLocal, formatDateOnly } = require('./lib/dateUtil');

function parsePort() {
  const args = process.argv.slice(2);
  const flagIndex = args.findIndex((a) => a === '--port' || a === '-p');
  if (flagIndex >= 0 && args[flagIndex + 1]) {
    const parsed = parseInt(args[flagIndex + 1], 10);
    if (!Number.isNaN(parsed)) return parsed;
  }
  if (process.env.PORT) {
    const parsed = parseInt(process.env.PORT, 10);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 8787;
}

const port = parsePort();
const rootDir = path.join(__dirname, '..');
const flowsDir = path.join(rootDir, 'Flows');
const wwwRoot = path.join(rootDir, 'wwwroot');
const logsDir = path.join(rootDir, 'logs');
const filesDir = path.join(rootDir, 'files');
// Carpeta que navega el buscador de "Certificado cliente (TLS mutuo)" en el
// diálogo de Perfil (ver /api/certs-browse) — ahí es donde hay que dejar los
// .crt/.key reales para poder encontrarlos con el buscador en vez de tipear
// la ruta a mano. Configurable con CERTS_BASE_DIR si no conviene que viva
// adentro de la carpeta de la app.
const certsBaseDir = process.env.CERTS_BASE_DIR ? path.resolve(process.env.CERTS_BASE_DIR) : path.join(rootDir, 'certs');

// --- Helpers de request/response --------------------------------------------

function getContentType(extension) {
  switch (extension.toLowerCase()) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
      return 'application/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    default:
      return 'application/octet-stream';
  }
}

function writeJsonResponse(res, statusCode, body) {
  const json = JSON.stringify(body === undefined ? null : body);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(json);
}

function writeFileResponse(res, filePath, contentType) {
  const data = fs.readFileSync(filePath);
  res.statusCode = 200;
  res.setHeader('Content-Type', contentType);
  res.end(data);
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const text = await readRequestBody(req);
  if (!text.trim()) return {};
  return JSON.parse(text);
}

function getBearerToken(req) {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/.exec(header);
  return match ? match[1].trim() : null;
}

function getClientAddress(req) {
  return (req.socket && req.socket.remoteAddress) || '?';
}

function getMaskedProfile(profileObj) {
  return {
    name: profileObj.name,
    baseUrl: profileObj.baseUrl,
    // URL base alternativa, para flows con "baseUrlField" propio (ver
    // "Transferencia DEBIN" / Nova-Link en el README) — un perfil puede
    // pegarle a más de un servidor sin necesitar un perfil por servidor.
    novaBaseUrl: profileObj.novaBaseUrl,
    authType: profileObj.authType,
    apiKeyHeaderName: profileObj.apiKeyHeaderName,
    hasApiKeyOrToken: !!profileObj.apiKeyOrToken,
    tokenUrl: profileObj.tokenUrl,
    clientId: profileObj.clientId,
    hasClientSecret: !!profileObj.clientSecret,
    predeterminado: !!profileObj.predeterminado,
    // TLS mutuo (ver "Transferencia DEBIN" / Nova-Link en el README): ruta al
    // .pfx en el disco del servidor, no un secreto en sí — se muestra
    // completa. La contraseña del .pfx sí se enmascara, mismo criterio que
    // apiKeyOrToken/clientSecret.
    clientCertPfxPath: profileObj.clientCertPfxPath,
    hasClientCertPassphrase: !!profileObj.clientCertPassphrase,
  };
}

// A diferencia de solo mirar el token, esto vuelve a chequear contra la
// tabla usuarios en MariaDB en cada request (no confía en el rol cacheado al
// hacer login): si un admin deshabilita o elimina a un usuario, o le cambia
// el rol, eso tiene efecto inmediato en la próxima request de esa sesión.
async function getAuthenticatedSession(req) {
  const token = getBearerToken(req);
  const session = securityStore.getSessionUser(token);
  if (!session) return null;

  const currentUser = await securityStore.findSecurityUser(rootDir, session.username);
  if (!currentUser || !currentUser.enabled) {
    securityStore.removeSession(token);
    return null;
  }

  session.role = currentUser.role;
  session.displayName = currentUser.displayName;
  return session;
}

// --- Handlers de rutas -------------------------------------------------------

async function handleLogin(req, res) {
  const payload = await readJsonBody(req);
  const username = String(payload.username || '');
  const password = String(payload.password || '');
  const clientAddress = getClientAddress(req);

  if (!username.trim() || !password.trim()) {
    writeJsonResponse(res, 400, { error: 'Usuario y contraseña son obligatorios.' });
    return;
  }

  const adConfig = await securityStore.getAdConfig(rootDir);
  const users = await securityStore.getSecurityUsers(rootDir);
  const localUser = users.find((u) => String(u.username).toLowerCase() === username.toLowerCase()) || null;

  // Bootstrap: si todavía no hay ningún usuario configurado localmente, el
  // primer login exitoso contra AD se auto-promueve a admin.
  const isBootstrap = users.length === 0;

  if (!isBootstrap && (!localUser || !localUser.enabled)) {
    securityStore.writeSecurityLog(logsDir, `LOGIN DENEGADO usuario='${username}' (no habilitado en la app) desde ${clientAddress}`);
    writeJsonResponse(res, 401, { error: 'Usuario no habilitado en esta aplicación. Pedile a un administrador que te dé de alta.' });
    return;
  }

  const adResult = await securityStore.testAdCredentials(adConfig, username, password);
  if (!adResult.ok) {
    securityStore.writeSecurityLog(logsDir, `LOGIN FALLIDO usuario='${username}' desde ${clientAddress} (${adResult.message})`);
    writeJsonResponse(res, 401, { error: adResult.message });
    return;
  }

  let effectiveUser = localUser;
  if (isBootstrap) {
    await securityStore.addOrUpdateSecurityUser(rootDir, username, 'admin', true, '');
    effectiveUser = await securityStore.findSecurityUser(rootDir, username);
    securityStore.writeSecurityLog(
      logsDir,
      `BOOTSTRAP: '${username}' se dio de alta como el primer administrador (login exitoso, sin usuarios configurados todavía)`
    );
  }

  const token = securityStore.newSession(effectiveUser.username, effectiveUser.role, effectiveUser.displayName);
  securityStore.writeSecurityLog(logsDir, `LOGIN OK usuario='${effectiveUser.username}' rol='${effectiveUser.role}' desde ${clientAddress}`);
  writeJsonResponse(res, 200, {
    token,
    username: effectiveUser.username,
    role: effectiveUser.role,
    displayName: effectiveUser.displayName,
  });
}

async function handleUsersPost(req, res, session) {
  if (!securityStore.testRoleCanManageUsers(session.role)) {
    writeJsonResponse(res, 403, { error: 'No tenés permiso para administrar usuarios.' });
    return;
  }
  const incoming = await readJsonBody(req);
  const targetUsername = String(incoming.username || '');
  const targetRole = String(incoming.role || '');
  const targetEnabled = !!incoming.enabled;

  if (!targetUsername.trim()) {
    writeJsonResponse(res, 400, { error: 'Falta el nombre de usuario.' });
    return;
  }
  if (!securityStore.getValidRoles().includes(targetRole)) {
    writeJsonResponse(res, 400, { error: `Rol inválido. Roles válidos: ${securityStore.getValidRoles().join(', ')}.` });
    return;
  }
  if (!targetEnabled && (await securityStore.testIsLastEnabledAdmin(rootDir, targetUsername))) {
    writeJsonResponse(res, 400, { error: 'No se puede deshabilitar al último administrador habilitado.' });
    return;
  }
  if (targetRole !== 'admin' && (await securityStore.testIsLastEnabledAdmin(rootDir, targetUsername))) {
    writeJsonResponse(res, 400, { error: 'No se puede sacarle el rol de administrador al último administrador habilitado.' });
    return;
  }

  await securityStore.addOrUpdateSecurityUser(rootDir, targetUsername, targetRole, targetEnabled, String(incoming.displayName || ''));
  securityStore.writeSecurityLog(
    logsDir,
    `USUARIO '${targetUsername}' (rol='${targetRole}', habilitado=${targetEnabled}) dado de alta/editado por '${session.username}'`
  );
  writeJsonResponse(res, 200, { ok: true });
}

async function handleUsersDelete(parsedUrl, res, session) {
  if (!securityStore.testRoleCanManageUsers(session.role)) {
    writeJsonResponse(res, 403, { error: 'No tenés permiso para administrar usuarios.' });
    return;
  }
  const targetUsername = parsedUrl.searchParams.get('username') || '';
  if (await securityStore.testIsLastEnabledAdmin(rootDir, targetUsername)) {
    writeJsonResponse(res, 400, { error: 'No se puede eliminar al último administrador habilitado.' });
    return;
  }
  await securityStore.removeSecurityUser(rootDir, targetUsername);
  securityStore.writeSecurityLog(logsDir, `USUARIO '${targetUsername}' eliminado por '${session.username}'`);
  writeJsonResponse(res, 200, { ok: true });
}

async function handleSecurityConfigPost(req, res, session) {
  if (!securityStore.testRoleCanManageUsers(session.role)) {
    writeJsonResponse(res, 403, { error: 'No tenés permiso para administrar usuarios.' });
    return;
  }
  const incoming = await readJsonBody(req);
  const adConfig = {
    server: String(incoming.server || ''),
    port: parseInt(incoming.port, 10) || 0,
    useSsl: !!incoming.useSsl,
    domain: String(incoming.domain || ''),
  };
  await securityStore.saveAdConfig(rootDir, adConfig);
  securityStore.writeSecurityLog(
    logsDir,
    `CONFIG AD actualizada por '${session.username}' (server='${adConfig.server}', domain='${adConfig.domain}')`
  );
  writeJsonResponse(res, 200, { ok: true });
}

// Perfiles y "Probar token": solo admin (los demás roles usan el perfil predeterminado).
function rechazarSinPermisoPerfiles(res, session, accion) {
  if (securityStore.testRoleCanManageProfiles(session.role)) return false;
  securityStore.writeSecurityLog(logsDir, `PERFILES DENEGADO usuario='${session.username}' rol='${session.role}' (${accion})`);
  writeJsonResponse(res, 403, { error: 'Solo el administrador puede ver o modificar los perfiles de conexión.' });
  return true;
}

// Perfil con el que ejecutan los flows los roles que no son admin: el marcado como
// predeterminado o, si hay uno solo, ese.
function perfilPredeterminado(profiles) {
  return profiles.find((p) => p.predeterminado) || (profiles.length === 1 ? profiles[0] : null);
}

async function handleProfilesPost(req, res, session) {
  if (rechazarSinPermisoPerfiles(res, session, 'guardar perfil')) return;
  const incoming = await readJsonBody(req);
  const profiles = await profileStore.getProfiles(rootDir);
  const existingIndex = profiles.findIndex((p) => p.name === incoming.name);

  const updated = {
    name: incoming.name,
    baseUrl: incoming.baseUrl,
    novaBaseUrl: incoming.novaBaseUrl,
    authType: incoming.authType,
    apiKeyHeaderName: incoming.apiKeyHeaderName,
    apiKeyOrToken: incoming.apiKeyOrToken,
    tokenUrl: incoming.tokenUrl,
    clientId: incoming.clientId,
    clientSecret: incoming.clientSecret,
    clientCertPfxPath: incoming.clientCertPfxPath,
    clientCertPassphrase: incoming.clientCertPassphrase,
    predeterminado: incoming.predeterminado === true || incoming.predeterminado === 'true' || incoming.predeterminado === 'on',
  };
  // Un solo perfil predeterminado.
  if (updated.predeterminado) for (const p of profiles) p.predeterminado = false;

  if (existingIndex >= 0) {
    // Si el form no mandó un secreto nuevo, conservar el que ya había guardado.
    if (!updated.apiKeyOrToken) updated.apiKeyOrToken = profiles[existingIndex].apiKeyOrToken;
    if (!updated.clientSecret) updated.clientSecret = profiles[existingIndex].clientSecret;
    if (!updated.clientCertPassphrase) updated.clientCertPassphrase = profiles[existingIndex].clientCertPassphrase;
    profiles[existingIndex] = updated;
  } else {
    profiles.push(updated);
  }

  await profileStore.saveProfiles(rootDir, profiles);
  writeJsonResponse(res, 200, { ok: true });
}

async function handleProfilesDelete(parsedUrl, res, session) {
  if (rechazarSinPermisoPerfiles(res, session, 'eliminar perfil')) return;
  const name = parsedUrl.searchParams.get('name') || '';
  const profiles = (await profileStore.getProfiles(rootDir)).filter((p) => p.name !== name);
  await profileStore.saveProfiles(rootDir, profiles);
  writeJsonResponse(res, 200, { ok: true });
}

function handleFlowsGet(res, session) {
  // "hidden": true saca un flow de esta lista sin sacarle la posibilidad de
  // ejecutarlo por nombre vía /api/run — ver Flows/recupera-cuentas-sql.json.
  // Los flows de ajuste ("grupo": "ajustes") solo los ve el admin.
  const verAjustes = securityStore.testRoleCanRunAjustes(session.role);
  const flows = flowStore.getFlows(flowsDir).filter((f) => !f.hidden && (f.grupo !== 'ajustes' || verAjustes));
  const summary = flows.map((f) => ({
    name: f.name,
    description: f.description,
    inputMode: f.inputMode,
    grupo: f.grupo || null,
    inputs: f.inputs,
    // Nombre corto opcional para el log/archivos de salida de esta corrida
    // (ver flowLogName en flowEngine.js) — el frontend lo necesita para
    // generar el mismo nombre de log ANTES de la primera llamada a
    // /api/run (ver batchLogFileName en runFlowFromCsv, wwwroot/app.js).
    logAlias: f.logAlias || null,
    steps: (f.steps || []).map((s) => ({ name: s.name, type: s.type || null })),
  }));
  writeJsonResponse(res, 200, summary);
}

async function handleRun(req, res, session) {
  const payload = await readJsonBody(req);

  const profiles = await profileStore.getProfiles(rootDir);
  // El admin elige el perfil; los demás roles ejecutan siempre con el predeterminado
  // (aunque manden otro nombre).
  const eligePerfil = securityStore.testRoleCanManageProfiles(session.role);
  const selectedProfile = eligePerfil ? profiles.find((p) => p.name === payload.profileName) || null : perfilPredeterminado(profiles);

  const flows = flowStore.getFlows(flowsDir);
  const selectedFlow = flows.find((f) => f.name === payload.flowName) || null;

  if (!selectedProfile) {
    writeJsonResponse(res, 400, {
      error: eligePerfil ? `Perfil '${payload.profileName}' no encontrado.` : 'No hay un perfil de conexión predeterminado: pedile al administrador que marque uno.',
    });
    return;
  }
  if (!selectedFlow) {
    writeJsonResponse(res, 400, { error: `Flow '${payload.flowName}' no encontrado.` });
    return;
  }
  if (!securityStore.testRoleCanRunFlow(session.role)) {
    securityStore.writeSecurityLog(
      logsDir,
      `EJECUCIÓN DENEGADA usuario='${session.username}' rol='${session.role}' flow='${selectedFlow.name}' (rol sin permiso para ejecutar)`
    );
    writeJsonResponse(res, 403, { error: `Tu rol ('${session.role}') no tiene permiso para ejecutar flows.` });
    return;
  }
  if (selectedFlow.grupo === 'ajustes' && !securityStore.testRoleCanRunAjustes(session.role)) {
    securityStore.writeSecurityLog(logsDir, `EJECUCIÓN DENEGADA usuario='${session.username}' rol='${session.role}' flow='${selectedFlow.name}' (ajustes: solo admin)`);
    writeJsonResponse(res, 403, { error: 'Los ajustes solo los puede ejecutar el rol admin.' });
    return;
  }
  const inputValues = {};
  if (payload.inputs) {
    for (const [key, value] of Object.entries(payload.inputs)) {
      inputValues[key] = String(value);
    }
  }

  const parametria = await parametriaStore.getParametria(rootDir);
  // payload.runLogFileName (opcional): el cliente lo manda para que varias
  // filas de un mismo archivo CSV terminen todas en el mismo log de
  // logs/http/ en vez de uno por fila (ver invokeFlow, que valida el
  // formato antes de confiarlo). Se devuelve el nombre realmente usado en
  // el header X-Run-Log-File para que el cliente lo reuse en la próxima
  // fila del mismo archivo.
  const { log, runLogFileName } = await flowEngine.invokeFlow(
    selectedProfile,
    selectedFlow,
    inputValues,
    logsDir,
    parametria,
    payload.runLogFileName ? String(payload.runLogFileName) : null,
    session.username
  );

  // Una entrada por cada corrida de /api/run (para un flow CSV, una por fila del
  // archivo) — nunca incluye inputs ni la respuesta (pueden traer datos
  // bancarios reales). El detalle completo de request/response de esta corrida
  // queda en su propio archivo bajo logs/http/ (ver flowEngine.js, invokeFlow).
  const okSteps = log.filter((e) => e.status === 'Success').length;
  const errorSteps = log.filter((e) => e.status !== 'Success').length;
  securityStore.writeSecurityLog(
    logsDir,
    `EJECUCIÓN flow='${selectedFlow.name}' perfil='${selectedProfile.name}' usuario='${session.username}' rol='${session.role}' pasos_ok=${okSteps} pasos_error=${errorSteps}`
  );

  res.setHeader('X-Run-Log-File', runLogFileName);
  writeJsonResponse(res, 200, log);
}

// runId es el MISMO identificador que ya generó el log de esta corrida (ver
// flowEngine.js, generateRunId — el cliente lo saca del nombre de log que le
// devolvió /api/run) — se valida acá con el mismo patrón (RUN_ID_PATTERN),
// única defensa contra path traversal en un endpoint que escribe archivos a
// partir de input del cliente. Compartir el runId entre log y archivo de
// salida es a propósito: "Archivos de salida" los encuentra por nombre, sin
// tener que parsear contenido de ningún archivo (ver handleOutputFilesGet).
// "kind" (pfout/dbnout/dbnconsulta) es solo para decidir si hay que además
// registrar el contenido en MariaDB (dbn_out/dbn_consulta) — no forma parte
// del nombre del archivo.
async function handleSaveOutput(req, res, session) {
  const payload = await readJsonBody(req);
  const runId = String(payload.runId || '');
  const variant = payload.variant === 'error' ? 'error' : 'ok';
  const kind = String(payload.kind || '');
  const content = String(payload.content || '');

  if (!flowEngine.RUN_ID_PATTERN.test(runId)) {
    writeJsonResponse(res, 400, { error: 'Identificador de corrida inválido.' });
    return;
  }

  if (!fs.existsSync(filesDir)) fs.mkdirSync(filesDir, { recursive: true });
  const fileName = variant === 'error' ? `${runId}-error.csv` : `${runId}.csv`;
  const filePath = path.join(filesDir, fileName);
  fs.writeFileSync(filePath, content, 'utf8');
  securityStore.writeSecurityLog(logsDir, `ARCHIVO DE SALIDA '${fileName}' guardado por '${session.username}'`);

  // Además del .csv en files/ (arriba), el contenido de dbnout-/dbnconsulta-
  // queda registrado en MariaDB con quién lo generó y cuándo (ver
  // debinOutputStore.js) — un registro que se puede consultar sin tener que
  // ir a buscar el archivo. Si esto falla (ej. MariaDB no disponible en ese
  // momento) no aborta la respuesta: el .csv ya se guardó bien, que es lo
  // principal de este endpoint; solo queda constancia del error en el log
  // de seguridad.
  if (kind === 'dbnout' || kind === 'dbnconsulta') {
    try {
      if (kind === 'dbnout') {
        await debinOutputStore.addDbnOutRows(rootDir, content, session.username);
      } else {
        await debinOutputStore.addDbnConsultaRows(rootDir, content, session.username);
      }
    } catch (err) {
      securityStore.writeSecurityLog(
        logsDir,
        `ERROR registrando '${fileName}' en MariaDB (dbn_out/dbn_consulta): ${err.message}`
      );
    }
  }

  writeJsonResponse(res, 200, { ok: true, fileName });
}

// Durante la corrida, fila por fila: agrega una línea al archivo de salida de esa
// corrida en files/ (lo crea con el encabezado si todavía no existe). Así, si el
// proceso se corta en el medio (se cierra el navegador, se cae la red, un error),
// el archivo ok/error ya tiene todas las filas procesadas hasta ese momento. Al
// terminar, /api/save-output lo reescribe completo con el mismo contenido.
// Agrega una línea al archivo de salida de una corrida (lo crea con el encabezado si no
// existe). Lo usan /api/append-output y las corridas en el servidor.
function agregarLineaSalida(runId, variant, header, line, usuario) {
  if (!flowEngine.RUN_ID_PATTERN.test(runId)) throw new Error('Identificador de corrida inválido.');
  if (!line || /[\r\n]/.test(line.replace(/"[^"]*"/g, ''))) throw new Error('Línea inválida.');
  if (!fs.existsSync(filesDir)) fs.mkdirSync(filesDir, { recursive: true });
  const fileName = variant === 'error' ? `${runId}-error.csv` : `${runId}.csv`;
  const filePath = path.join(filesDir, fileName);
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, header ? `${header}\r\n${line}` : line, 'utf8');
    securityStore.writeSecurityLog(logsDir, `ARCHIVO DE SALIDA '${fileName}' iniciado por '${usuario}' (se completa fila por fila)`);
  } else {
    fs.appendFileSync(filePath, `\r\n${line}`, 'utf8');
  }
  return fileName;
}

// Guarda (reescribe) el archivo de salida completo de una corrida.
function guardarArchivoSalida(runId, variant, content, usuario) {
  if (!flowEngine.RUN_ID_PATTERN.test(runId)) throw new Error('Identificador de corrida inválido.');
  if (!fs.existsSync(filesDir)) fs.mkdirSync(filesDir, { recursive: true });
  const fileName = variant === 'error' ? `${runId}-error.csv` : `${runId}.csv`;
  fs.writeFileSync(path.join(filesDir, fileName), content, 'utf8');
  securityStore.writeSecurityLog(logsDir, `ARCHIVO DE SALIDA '${fileName}' guardado por '${usuario}'`);
  return fileName;
}

async function handleAppendOutput(req, res, session) {
  const payload = await readJsonBody(req);
  const runId = String(payload.runId || '');
  const variant = payload.variant === 'error' ? 'error' : 'ok';
  const header = payload.header == null ? '' : String(payload.header);
  const line = String(payload.line || '');
  if (!flowEngine.RUN_ID_PATTERN.test(runId)) {
    writeJsonResponse(res, 400, { error: 'Identificador de corrida inválido.' });
    return;
  }
  if (!line || /[\r\n]/.test(line.replace(/"[^"]*"/g, ''))) {
    writeJsonResponse(res, 400, { error: 'Línea inválida.' });
    return;
  }
  if (!fs.existsSync(filesDir)) fs.mkdirSync(filesDir, { recursive: true });
  const fileName = variant === 'error' ? `${runId}-error.csv` : `${runId}.csv`;
  const filePath = path.join(filesDir, fileName);
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, header ? `${header}\r\n${line}` : line, 'utf8');
    securityStore.writeSecurityLog(logsDir, `ARCHIVO DE SALIDA '${fileName}' iniciado por '${session.username}' (se completa fila por fila)`);
  } else {
    fs.appendFileSync(filePath, `\r\n${line}`, 'utf8');
  }
  writeJsonResponse(res, 200, { ok: true, fileName });
}

// El cliente llama a esto una sola vez, al terminar de procesar un CSV
// completo (después de guardar los archivos ok/error con /api/save-output),
// para anexarle al log de esa corrida (logs/http/) un resumen: qué flow fue,
// quién lo corrió, y los nombres de los archivos que quedaron guardados —
// así "Archivos de salida" puede armar una fila por corrida sin necesitar
// una tabla nueva en la base (ver appendRunSummary en flowEngine.js). El
// usuario SIEMPRE es el de la sesión (session.username), nunca el que
// mande el cliente en el body — evita que alguien falsifique quién corrió qué.
async function handleRunSummaryPost(req, res, session) {
  const payload = await readJsonBody(req);
  const logFileName = String(payload.logFileName || '');

  try {
    flowEngine.appendRunSummary(logsDir, logFileName, {
      flowName: payload.flowName ? String(payload.flowName) : null,
      username: session.username,
      okFileName: payload.okFileName ? String(payload.okFileName) : null,
      errorFileName: payload.errorFileName ? String(payload.errorFileName) : null,
      pasosOk: payload.pasosOk != null ? Number(payload.pasosOk) : null,
      pasosError: payload.pasosError != null ? Number(payload.pasosError) : null,
    });
  } catch (err) {
    writeJsonResponse(res, 400, { error: err.message });
    return;
  }
  writeJsonResponse(res, 200, { ok: true });
}

// El archivo ok comparte el runId tal cual (mismo nombre que el log, sin
// "http/" ni ".log"); el de error es el mismo runId + "-error" al final —
// ver handleSaveOutput. Única defensa anti path-traversal al leer un nombre
// de archivo que llega por querystring.
const OUTPUT_FILE_NAME_PATTERN = new RegExp(`^${flowEngine.RUN_ID_PATTERN.source.slice(1, -1)}(-error)?\\.csv$`);

// Una fila por CORRIDA (no por archivo suelto): el nombre del log YA ES el
// runId (ver generateRunId en flowEngine.js). Casi siempre el archivo ok/
// error comparte ese runId (files/<runId>.csv / <runId>-error.csv, ver
// handleSaveOutput), así que de entrada se asume ese patrón — pero
// "Transferencia DEBIN - File" guarda su archivo "ok" (dbnconsulta-..., el
// detalle completo) con un runId PROPIO, no el de la corrida (ver
// saveOutputFiles/consultaOkFileName en wwwroot/app.js): para esos casos
// hay que confiar en summary.okFileName/errorFileName (lo que la corrida
// reportó de verdad que guardó, ver postRunSummary) en vez del patrón fijo.
// El resumen que /api/run-summary anexa al log (ver appendRunSummary/
// parseRunSummary) también enriquece la fila con quién la corrió, qué flow
// fue y los pasos ok/error — si un log no tiene resumen (corrida de antes
// de este feature, o un CSV que se cortó antes de terminar), la fila sale
// igual, con esos campos en null pero el archivo por patrón (si existe)
// sigue siendo descargable.
function handleOutputFilesGet(res) {
  const httpLogsDir = path.join(logsDir, HTTP_LOG_SUBDIR);
  if (!fs.existsSync(httpLogsDir)) {
    writeJsonResponse(res, 200, []);
    return;
  }
  const runs = fs
    .readdirSync(httpLogsDir)
    .filter((name) => HTTP_LOG_FILE_NAME_PATTERN.test(name))
    .map((name) => {
      const filePath = path.join(httpLogsDir, name);
      const stat = fs.statSync(filePath);
      const runId = name.replace(/\.log$/, '');

      let summary = null;
      try {
        summary = flowEngine.parseRunSummary(fs.readFileSync(filePath, 'utf8'));
      } catch (err) {
        // Log corrupto o ilegible: la corrida sale igual en la lista, solo sin resumen.
      }

      // OUTPUT_FILE_NAME_PATTERN valida summary.okFileName/errorFileName
      // antes de confiar en ellos (mismo chequeo anti path-traversal que ya
      // hace handleOutputFileContentGet): un valor fuera de ese formato
      // (log corrupto, instalación vieja) cae al patrón fijo de siempre.
      const okFileName =
        summary && summary.okFileName && OUTPUT_FILE_NAME_PATTERN.test(summary.okFileName)
          ? summary.okFileName
          : `${runId}.csv`;
      const errorFileName =
        summary && summary.errorFileName && OUTPUT_FILE_NAME_PATTERN.test(summary.errorFileName)
          ? summary.errorFileName
          : `${runId}-error.csv`;

      return {
        logFileName: name,
        mtime: stat.mtime.toISOString(),
        flowName: summary ? summary.flowName : null,
        username: summary ? summary.username : null,
        okFileName: fs.existsSync(path.join(filesDir, okFileName)) ? okFileName : null,
        errorFileName: fs.existsSync(path.join(filesDir, errorFileName)) ? errorFileName : null,
        pasosOk: summary ? summary.pasosOk : null,
        pasosError: summary ? summary.pasosError : null,
      };
    })
    .sort((a, b) => b.mtime.localeCompare(a.mtime));
  writeJsonResponse(res, 200, runs);
}

// Nombres de flow que puede mostrar el Dashboard (los 3 que mueven plata) —
// los mismos 3 nombres exactos que usan los .json de Flows/ (ver
// parseRunSummary/summary.flowName), para filtrar las corridas de
// handleOutputFilesGet que no son de ninguno de estos 3 (ej. "Consultar
// CBU" u otros flows auxiliares).
const DASHBOARD_FLOW_NAMES = ['Alta de Plazo Fijos - File', 'Pago de Plazo Fijos', 'Transferencia DEBIN - File'];

// Copia local de parseCsvLine/parseCsvText — mismo caso que
// node/lib/debinOutputStore.js y wwwroot/app.js (ver comentario ahí): no
// vale la pena un módulo compartido para un parser de 2 funciones.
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
      cells.push(cell);
      cell = '';
    } else {
      cell += ch;
    }
  }
  cells.push(cell);
  return cells;
}

function parseCsvText(text) {
  return text
    .split(/\r\n|\r|\n/)
    .filter((line) => line.length > 0)
    .map(parseCsvLine);
}

// De cada archivo de error (files/<runId>-error.csv) solo nos interesan 3
// datos por fila: con qué comprobante buscar en el log, el CUIT para
// identificar al cliente, y el motivo del rechazo. El layout de columnas
// difiere por flow (ver comentario en wwwroot/app.js sobre
// state.errorRows.push, y el armado de errorRows de "Pago de Plazo
// Fijos"): "Alta de Plazo Fijos - File" y "Transferencia DEBIN - File" no
// llevan encabezado (son la fila de entrada tal cual + idMensaje + motivo),
// "Pago de Plazo Fijos" sí.
function parseErrorFileRows(flowName, csvContent) {
  const lines = parseCsvText(csvContent);
  if (lines.length === 0) return [];

  if (flowName === 'Alta de Plazo Fijos - File') {
    // cuit, apellidoNombre, importe, plazo, numeroComprobante, circuito, idMensaje, motivo
    return lines.map((cols) => ({
      numeroComprobante: cols[4] || '',
      cuit: cols[0] || '',
      motivo: cols[cols.length - 1] || '',
    }));
  }

  if (flowName === 'Transferencia DEBIN - File') {
    // creditoCuit, creditoCbu, creditoTitular, debitoCuit, debitoCbu, debitoTitular, idComprobante, moneda, importe, idMensaje, motivo
    return lines.map((cols) => ({
      numeroComprobante: cols[6] || '',
      cuit: cols[0] || '',
      motivo: cols[cols.length - 1] || '',
    }));
  }

  if (flowName === 'Pago de Plazo Fijos') {
    // Con encabezado: idMensaje,cuit,apellidoNombre,numeroComprobante,importe,cajaAhorro,fechaVencimiento,motivo
    const header = lines[0];
    const idx = (col) => header.indexOf(col);
    return lines.slice(1).map((cols) => ({
      numeroComprobante: cols[idx('numeroComprobante')] || '',
      cuit: cols[idx('cuit')] || '',
      motivo: cols[idx('motivo')] || '',
    }));
  }

  return [];
}

// Agrupa por día local (no UTC) el mismo criterio que usa "Archivos de
// salida" para su filtro de fechas en wwwroot/app.js
// (formatDateOnlyLocal): año-mes-día de la hora local del servidor, no de
// toISOString() (que es UTC y puede correr la fecha de corridas hechas
// cerca de medianoche).
function formatDateOnlyLocal(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// GET /api/dashboard?from=yyyy-MM-dd&to=yyyy-MM-dd — resumen del día (o del
// rango pedido) de los 3 flows que mueven plata, para el panel de
// Dashboard. Reusa el mismo escaneo de logs/http/ que handleOutputFilesGet
// (mismo resumen por corrida, ver appendRunSummary/parseRunSummary), pero
// además abre cada errorFileName para sacar comprobante+motivo por fila:
// el resumen de la corrida (pasosOk/pasosError) no alcanza para eso, hay
// que leer el CSV de error ya guardado en files/.
function handleDashboardGet(parsedUrl, res) {
  const from = parsedUrl.searchParams.get('from') || '';
  const to = parsedUrl.searchParams.get('to') || '';

  const httpLogsDir = path.join(logsDir, HTTP_LOG_SUBDIR);
  if (!fs.existsSync(httpLogsDir)) {
    writeJsonResponse(res, 200, { porFlow: [], errores: [] });
    return;
  }

  const runs = fs
    .readdirSync(httpLogsDir)
    .filter((name) => HTTP_LOG_FILE_NAME_PATTERN.test(name))
    .map((name) => {
      const filePath = path.join(httpLogsDir, name);
      const stat = fs.statSync(filePath);
      const runId = name.replace(/\.log$/, '');

      let summary = null;
      try {
        summary = flowEngine.parseRunSummary(fs.readFileSync(filePath, 'utf8'));
      } catch (err) {
        // Log corrupto o ilegible: se descarta para el Dashboard (igual que
        // una corrida sin resumen no aporta flowName/pasosOk/pasosError).
      }
      if (!summary || !summary.flowName) return null;

      const errorFileName = `${runId}-error.csv`;
      return {
        logFileName: name,
        mtime: stat.mtime,
        flowName: summary.flowName,
        pasosOk: summary.pasosOk || 0,
        pasosError: summary.pasosError || 0,
        errorFileName: fs.existsSync(path.join(filesDir, errorFileName)) ? errorFileName : null,
      };
    })
    .filter((run) => run && DASHBOARD_FLOW_NAMES.includes(run.flowName))
    .filter((run) => {
      const day = formatDateOnlyLocal(run.mtime);
      if (from && day < from) return false;
      if (to && day > to) return false;
      return true;
    });

  const porFlowMap = new Map();
  for (const flowName of DASHBOARD_FLOW_NAMES) {
    porFlowMap.set(flowName, { flowName, corridas: 0, ok: 0, error: 0 });
  }
  for (const run of runs) {
    const entry = porFlowMap.get(run.flowName);
    entry.corridas++;
    entry.ok += run.pasosOk;
    entry.error += run.pasosError;
  }

  const errores = [];
  for (const run of runs) {
    if (!run.errorFileName) continue;
    let csvContent = '';
    try {
      csvContent = fs.readFileSync(path.join(filesDir, run.errorFileName), 'utf8');
    } catch (err) {
      continue; // Archivo listado pero ya no accesible (borrado a mano, etc.): se omite.
    }
    for (const row of parseErrorFileRows(run.flowName, csvContent)) {
      errores.push({
        hora: run.mtime.toISOString(),
        flowName: run.flowName,
        logFileName: run.logFileName,
        numeroComprobante: row.numeroComprobante,
        cuit: row.cuit,
        motivo: row.motivo,
      });
    }
  }
  errores.sort((a, b) => b.hora.localeCompare(a.hora));

  writeJsonResponse(res, 200, { porFlow: Array.from(porFlowMap.values()), errores });
}

// Una corrida cortada antes de guardar su resumen no tiene flowName, pero sí
// puede tener su archivo de error: se reconoce por el sufijo del runId
// (logAlias del flow, o el slug del name si no tiene — ver flowLogName en
// flowEngine.js).
const CONCILIACION_RUN_ID_SUFFIXES = {
  'Alta de Plazo Fijos - File': 'Alta-PF',
  'Transferencia DEBIN - File': 'transferencia-debin-file',
  'Pago de Plazo Fijos': 'Pago-PF',
};

function csvEscape(value) {
  const str = value == null ? '' : String(value);
  return /[",\r\n]/.test(str) ? '"' + str.replace(/"/g, '""') + '"' : str;
}

// files/<runId><fileSuffix>.csv ('-error' o '' para el OK) de cada corrida
// de flowName terminada ese día (mtime del log, mismo criterio que el
// Dashboard), ya parseado en filas.
function readRunFilesDelDia(flowName, fecha, fileSuffix) {
  const httpLogsDir = path.join(logsDir, HTTP_LOG_SUBDIR);
  if (!fs.existsSync(httpLogsDir)) return [];
  const runIdPattern = new RegExp(`^\\d{18}-${CONCILIACION_RUN_ID_SUFFIXES[flowName]}$`);
  const result = [];
  for (const name of fs.readdirSync(httpLogsDir)) {
    if (!HTTP_LOG_FILE_NAME_PATTERN.test(name)) continue;
    const logPath = path.join(httpLogsDir, name);
    const mtime = fs.statSync(logPath).mtime;
    if (formatDateOnlyLocal(mtime) !== fecha) continue;

    const runId = name.replace(/\.log$/, '');
    const errorPath = path.join(filesDir, `${runId}${fileSuffix}.csv`);
    if (!fs.existsSync(errorPath)) continue;

    let summary = null;
    try {
      summary = flowEngine.parseRunSummary(fs.readFileSync(logPath, 'utf8'));
    } catch (err) {
      // Sin resumen: se decide por el sufijo del runId.
    }
    const esDelFlow = summary && summary.flowName ? summary.flowName === flowName : runIdPattern.test(runId);
    if (!esDelFlow) continue;

    let content;
    try {
      content = fs.readFileSync(errorPath, 'utf8');
    } catch (err) {
      continue;
    }
    result.push({ fecha: formatLocal(mtime), usuario: summary ? summary.username : '', lines: parseCsvText(content) });
  }
  return result;
}

// Archivo de error sin encabezado ("Alta de Plazo Fijos - File" y
// "Transferencia DEBIN - File"): la fila de entrada tal cual + idMensaje + motivo.
function readErrorRowsDelDia(flowName, fecha) {
  return readRunFilesDelDia(flowName, fecha, '-error').flatMap(({ fecha: fechaCorrida, usuario, lines }) =>
    lines.map((cols) => ({ fecha: fechaCorrida, usuario, cols }))
  );
}

// Archivo con encabezado ("Pago de Plazo Fijos", OK y error): cada fila como
// objeto por nombre de columna (archivos viejos pueden no tener "circuito").
function readRunRecordsDelDia(flowName, fecha, fileSuffix) {
  return readRunFilesDelDia(flowName, fecha, fileSuffix).flatMap(({ fecha: fechaCorrida, usuario, lines }) => {
    const [header, ...data] = lines;
    if (!header) return [];
    return data.map((cols) => {
      const record = {};
      header.forEach((col, i) => (record[col] = cols[i] != null ? cols[i] : ''));
      return { fecha: fechaCorrida, usuario, record };
    });
  });
}

const CONCILIACION_TRANSFERENCIAS_HEADERS = [
  'fecha', 'idMensaje', 'idComprobante', 'idOperacion',
  'debitoCuit', 'debitoCbu', 'debitoTitular',
  'creditoCuit', 'creditoCbu', 'creditoTitular',
  'moneda', 'importe', 'realizado',
  'codigoRespuesta', 'descripcionRespuesta', 'estadoCodigo', 'estadoDescripcion',
  'errorConsulta', 'motivo', 'usuario',
];

// Todas las transferencias del día: las de dbn_consulta (realizadas, y las
// rechazadas que ya quedan ahí — rechazo de negocio, límite diario, CUIT que
// no coincide) más las del archivo de error que nunca llegaron a dbn_consulta
// (CBU inválido, error de comunicación), sin repetir por idMensaje.
async function buildConciliacionTransferencias(fecha) {
  const dbRows = await debinOutputStore.getConsultaRowsDelDia(rootDir, fecha);
  const rows = dbRows.map((r) => ({
    fecha: r.ejecutado_en,
    idMensaje: r.id_mensaje,
    idComprobante: r.id_comprobante,
    idOperacion: r.id_operacion,
    debitoCuit: r.debito_cuit,
    debitoCbu: r.debito_cbu,
    debitoTitular: r.debito_titular,
    creditoCuit: r.credito_cuit,
    creditoCbu: r.credito_cbu,
    creditoTitular: r.credito_titular,
    moneda: r.moneda,
    importe: r.importe,
    realizado: r.realizado === 's' ? 'SI' : 'NO',
    codigoRespuesta: r.codigo_respuesta,
    descripcionRespuesta: r.descripcion_respuesta,
    estadoCodigo: r.estado_codigo || '',
    estadoDescripcion: r.estado_descripcion || '',
    errorConsulta: r.error_consulta,
    motivo: r.realizado === 's' ? '' : r.estado_descripcion || r.descripcion_respuesta || '',
    usuario: r.ejecutado_por,
  }));

  const idMensajesEnBase = new Set(rows.map((r) => r.idMensaje).filter(Boolean));
  for (const { fecha: fechaCorrida, usuario, cols } of readErrorRowsDelDia('Transferencia DEBIN - File', fecha)) {
    // creditoCuit, creditoCbu, creditoTitular, debitoCuit, debitoCbu, debitoTitular, idComprobante, moneda, importe, idMensaje, motivo
    const idMensaje = cols[cols.length - 2] || '';
    if (idMensaje && idMensajesEnBase.has(idMensaje)) continue;
    rows.push({
      fecha: fechaCorrida,
      idMensaje,
      idComprobante: cols[6] || '',
      idOperacion: '',
      debitoCuit: cols[3] || '',
      debitoCbu: cols[4] || '',
      debitoTitular: cols[5] || '',
      creditoCuit: cols[0] || '',
      creditoCbu: cols[1] || '',
      creditoTitular: cols[2] || '',
      moneda: cols[7] || '',
      importe: cols[8] || '',
      realizado: 'NO',
      codigoRespuesta: '',
      descripcionRespuesta: '',
      estadoCodigo: '',
      estadoDescripcion: '',
      errorConsulta: '',
      motivo: cols[cols.length - 1] || '',
      usuario,
    });
  }
  return rows;
}

const CONCILIACION_PLAZOS_FIJOS_HEADERS = [
  'fecha', 'idMensaje', 'cuit', 'apellidoNombre', 'numeroComprobante', 'circuito',
  'monto', 'plazo', 'cajaAhorro', 'operacion', 'importeNeto', 'tna', 'fechaVencimiento',
  'realizado', 'motivo', 'usuario',
];

// Altas del día: las exitosas de operaciones_procesadas más las fallidas de
// los archivos de error de "Alta de Plazo Fijos - File".
async function buildConciliacionPlazosFijos(fecha) {
  const dbRows = await processedOperationsStore.getAltasDelDia(rootDir, fecha);
  const rows = dbRows.map((r) => ({
    fecha: r.processed_at,
    idMensaje: r.id_mensaje,
    cuit: r.cuit,
    apellidoNombre: r.apellido_nombre,
    numeroComprobante: r.numero_comprobante,
    circuito: r.tipo_circuito,
    monto: r.monto,
    plazo: r.plazo,
    cajaAhorro: r.caja_ahorro,
    operacion: r.operacion,
    importeNeto: r.importe_neto,
    tna: r.tna,
    fechaVencimiento: r.fecha_vencimiento,
    realizado: 'SI',
    motivo: '',
    usuario: r.processed_by,
  }));

  const idMensajesEnBase = new Set(rows.map((r) => r.idMensaje).filter(Boolean));
  for (const { fecha: fechaCorrida, usuario, cols } of readErrorRowsDelDia('Alta de Plazo Fijos - File', fecha)) {
    // cuit, apellidoNombre, monto, plazo, numeroComprobante, circuito, idMensaje, motivo
    const idMensaje = cols[cols.length - 2] || '';
    if (idMensaje && idMensajesEnBase.has(idMensaje)) continue;
    rows.push({
      fecha: fechaCorrida,
      idMensaje,
      cuit: cols[0] || '',
      apellidoNombre: cols[1] || '',
      numeroComprobante: cols[4] || '',
      circuito: cols[5] || '',
      monto: cols[2] || '',
      plazo: cols[3] || '',
      cajaAhorro: '',
      operacion: '',
      importeNeto: '',
      tna: '',
      fechaVencimiento: '',
      realizado: 'NO',
      motivo: cols[cols.length - 1] || '',
      usuario,
    });
  }
  return rows;
}

const CONCILIACION_PAGOS_PLAZOS_FIJOS_HEADERS = [
  'fecha', 'idMensaje', 'cuit', 'apellidoNombre', 'numeroComprobante', 'operacion', 'circuito',
  'importe', 'cajaAhorro', 'fechaVencimiento', 'realizado', 'motivo', 'usuario',
];

// Pagos del día de "Pago de Plazo Fijos":
// - realizados (SI): los marcados como pagados ese día en
//   operaciones_procesadas (pf_pagado_en) — se marcan fila por fila, así que
//   están aunque la corrida se haya cortado;
// - del archivo OK de cada corrida: los de circuito 1 (NO: listados sin
//   movimiento bancario) y los pagados que no estén en la base (pagos de
//   antes de existir pf_pagado_en);
// - del archivo de error de cada corrida: los fallidos (NO, con motivo).
// Sin repetir por idMensaje.
async function buildConciliacionPagosPlazosFijos(fecha) {
  const dbRows = await processedOperationsStore.getPagosDelDia(rootDir, fecha);
  const rows = dbRows.map((r) => ({
    fecha: r.pf_pagado_en,
    idMensaje: r.pf_pago_id_mensaje,
    cuit: r.cuit,
    apellidoNombre: r.apellido_nombre,
    numeroComprobante: r.numero_comprobante,
    operacion: r.operacion,
    circuito: r.tipo_circuito,
    importe: r.importe_neto,
    cajaAhorro: r.caja_ahorro,
    fechaVencimiento: r.fecha_vencimiento,
    realizado: 'SI',
    motivo: '',
    usuario: r.pf_pagado_por,
  }));

  const idMensajesVistos = new Set(rows.map((r) => r.idMensaje).filter(Boolean));
  const fromFile = (fechaCorrida, usuario, record, realizado, motivo) => ({
    fecha: fechaCorrida,
    idMensaje: record.idMensaje || '',
    cuit: record.cuit || '',
    apellidoNombre: record.apellidoNombre || '',
    numeroComprobante: record.numeroComprobante || '',
    operacion: '',
    circuito: record.circuito || '',
    importe: record.importe || '',
    cajaAhorro: record.cajaAhorro || '',
    fechaVencimiento: record.fechaVencimiento || '',
    realizado,
    motivo,
    usuario,
  });

  for (const { fecha: fechaCorrida, usuario, record } of readRunRecordsDelDia('Pago de Plazo Fijos', fecha, '')) {
    if (record.idMensaje && idMensajesVistos.has(record.idMensaje)) continue;
    idMensajesVistos.add(record.idMensaje);
    rows.push(
      record.circuito === '1'
        ? fromFile(fechaCorrida, usuario, record, 'NO', 'Circuito 1: sin movimiento bancario (solo constancia)')
        : fromFile(fechaCorrida, usuario, record, 'SI', '')
    );
  }
  for (const { fecha: fechaCorrida, usuario, record } of readRunRecordsDelDia('Pago de Plazo Fijos', fecha, '-error')) {
    if (record.idMensaje && idMensajesVistos.has(record.idMensaje)) continue;
    rows.push(fromFile(fechaCorrida, usuario, record, 'NO', record.motivo || ''));
  }
  return rows;
}

// GET /api/dbn-consulta-dia?fecha=yyyy-MM-dd — filas de dbn_consulta de ese día
// (con el detalle de la consulta DEBIN) para regenerar el archivo dbnconsulta.
async function handleDbnConsultaDiaGet(parsedUrl, res, session) {
  const fecha = parsedUrl.searchParams.get('fecha') || '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) {
    writeJsonResponse(res, 400, { error: 'Fecha inválida (formato yyyy-MM-dd).' });
    return;
  }
  const rows = await debinOutputStore.getConsultaRowsCompletosDelDia(rootDir, fecha);
  securityStore.writeSecurityLog(logsDir, `DBNCONSULTA del ${fecha} generado por '${session.username}' (${rows.length} fila(s))`);
  writeJsonResponse(res, 200, { fecha, filas: rows.length, rows });
}

// GET /api/conciliacion?tipo=transferencias|plazos-fijos|pagos-plazos-fijos&fecha=yyyy-MM-dd —
// archivo diario para conciliar contra el core, con realizado SI/NO por fila.
async function handleConciliacionGet(parsedUrl, res, session) {
  const tipo = parsedUrl.searchParams.get('tipo') || '';
  const fecha = parsedUrl.searchParams.get('fecha') || '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) {
    writeJsonResponse(res, 400, { error: 'Fecha inválida (formato yyyy-MM-dd).' });
    return;
  }
  let headers;
  let rows;
  if (tipo === 'transferencias') {
    headers = CONCILIACION_TRANSFERENCIAS_HEADERS;
    rows = await buildConciliacionTransferencias(fecha);
  } else if (tipo === 'plazos-fijos') {
    headers = CONCILIACION_PLAZOS_FIJOS_HEADERS;
    rows = await buildConciliacionPlazosFijos(fecha);
  } else if (tipo === 'pagos-plazos-fijos') {
    headers = CONCILIACION_PAGOS_PLAZOS_FIJOS_HEADERS;
    rows = await buildConciliacionPagosPlazosFijos(fecha);
  } else {
    writeJsonResponse(res, 400, { error: 'Tipo inválido (transferencias, plazos-fijos o pagos-plazos-fijos).' });
    return;
  }

  rows.sort((a, b) => String(a.fecha).localeCompare(String(b.fecha)));
  const lines = [headers.join(',')];
  for (const row of rows) lines.push(headers.map((h) => csvEscape(row[h])).join(','));

  const name = `conciliacion-${tipo}-${fecha}.csv`;
  securityStore.writeSecurityLog(logsDir, `CONCILIACION '${name}' descargada por '${session.username}' (${rows.length} fila(s))`);
  writeJsonResponse(res, 200, { name, content: lines.join('\r\n'), filas: rows.length });
}

// Rechazados de ApiCore del día para la conciliación con IBS: las filas de los
// archivos de error de cada corrida, sin las que quedaron realizadas
// (mismo idMensaje) — esas ya están del lado de las realizadas.
function readAltasRechazadasDelDia(fecha, altas) {
  const realizadas = new Set(altas.map((a) => a.id_mensaje).filter(Boolean));
  const rows = [];
  for (const { fecha: fechaCorrida, usuario, cols } of readErrorRowsDelDia('Alta de Plazo Fijos - File', fecha)) {
    // cuit, apellidoNombre, monto, plazo, numeroComprobante, circuito, idMensaje, motivo
    const idMensaje = cols[cols.length - 2] || '';
    if (idMensaje && realizadas.has(idMensaje)) continue;
    rows.push({
      fecha: fechaCorrida,
      idMensaje,
      cuit: cols[0] || '',
      apellidoNombre: cols[1] || '',
      numeroComprobante: cols[4] || '',
      circuito: cols[5] || '',
      importe: cols[2] || '',
      motivo: cols[cols.length - 1] || '',
      usuario,
    });
  }
  return rows;
}

function readPagosRechazadosDelDia(fecha, operaciones) {
  const pagados = new Set(operaciones.map((o) => o.pf_pago_id_mensaje).filter(Boolean));
  const rows = [];
  for (const { fecha: fechaCorrida, usuario, record } of readRunRecordsDelDia('Pago de Plazo Fijos', fecha, '-error')) {
    if (record.idMensaje && pagados.has(record.idMensaje)) continue;
    rows.push({
      fecha: fechaCorrida,
      idMensaje: record.idMensaje || '',
      cuit: record.cuit || '',
      apellidoNombre: record.apellidoNombre || '',
      numeroComprobante: record.numeroComprobante || '',
      circuito: record.circuito || '',
      importe: record.importe || '',
      motivo: record.motivo || '',
      usuario,
    });
  }
  return rows;
}

// Filas del archivo de error de "Transferencia DEBIN - File" de cada día del
// rango que nunca llegaron a dbn_consulta, con la forma de una fila de esa
// tabla (para que el conciliador las trate igual que a las rechazadas).
function readTransferenciasRechazadasArchivo(desde, hasta, apiRows) {
  const enBase = new Set(apiRows.map((r) => r.id_mensaje).filter(Boolean));
  const rows = [];
  for (let dia = desde; dia <= hasta; dia = new Date(Date.parse(`${dia}T00:00:00Z`) + 86400000).toISOString().slice(0, 10)) {
    for (const { fecha: fechaCorrida, usuario, cols } of readErrorRowsDelDia('Transferencia DEBIN - File', dia)) {
      // creditoCuit, creditoCbu, creditoTitular, debitoCuit, debitoCbu, debitoTitular, idComprobante, moneda, importe, idMensaje, motivo
      const idMensaje = cols[cols.length - 2] || '';
      if (idMensaje && enBase.has(idMensaje)) continue;
      rows.push({
        ejecutado_en: fechaCorrida,
        id_mensaje: idMensaje,
        id_comprobante: cols[6] || '',
        id_operacion: '',
        debito_cuit: cols[3] || '',
        debito_cbu: cols[4] || '',
        debito_titular: cols[5] || '',
        credito_cuit: cols[0] || '',
        moneda: cols[7] || '',
        importe: cols[8] || '',
        realizado: 'n',
        estado_descripcion: cols[cols.length - 1] || '',
        ejecutado_por: usuario,
      });
    }
  }
  return rows;
}

// Archivos de BankService del pedido ([{ nombre, contenido }]) -> los válidos, o un error.
const BANKSERVICE_MAX_BYTES = 25 * 1024 * 1024;
function archivosBankServiceDelPedido(payload) {
  const archivos = Array.isArray(payload.archivos) ? payload.archivos : [];
  const validos = archivos.filter((a) => a && typeof a.nombre === 'string' && typeof a.contenido === 'string' && a.contenido.trim());
  if (validos.length > 6 || validos.reduce((s, a) => s + a.contenido.length, 0) > BANKSERVICE_MAX_BYTES) {
    return { error: 'Demasiados archivos o demasiado grandes (máximo 6 y 25 MB en total).' };
  }
  return { validos: validos.map((a) => ({ nombre: path.basename(a.nombre), contenido: a.contenido })) };
}

// --- Conciliación Transferencias CA -> CC ----------------------------------------

// POST /api/transf-ca-cc/bankservice { archivos: [{ nombre, contenido }] }: carga de
// BankService (una transacción por archivo; un archivo ya cargado no se procesa).
async function handleTransfCaCcCargaPost(req, res, session) {
  const { validos, error } = archivosBankServiceDelPedido(await readJsonBody(req));
  if (error || validos.length === 0) {
    writeJsonResponse(res, 400, { error: error || 'Elegí al menos un archivo de BankService.' });
    return;
  }
  const resultados = await transfCaCc.cargarBankService(rootDir, validos, session.username, formatLocal(new Date()));
  for (const r of resultados) {
    securityStore.writeSecurityLog(
      logsDir,
      `BANKSERVICE '${r.nombre}' por '${session.username}': ` +
        (r.error ? `error: ${r.error}` : r.yaCargado ? 'archivo ya cargado' : `${r.insertadas} insertadas, ${r.actualizadas} actualizadas, ${r.sinCambios} sin cambios, ${r.rechazadas} rechazadas, ${r.conflictos.length} conflictos`)
    );
  }
  writeJsonResponse(res, 200, { resultados });
}

// GET /api/transf-ca-cc/cargas[?id=N]: historial de cargas, o rechazos y conflictos de una.
async function handleTransfCaCcCargasGet(parsedUrl, res) {
  const id = parsedUrl.searchParams.get('id');
  if (id) {
    const detalle = await transfCaCc.detalleCarga(rootDir, Number(id));
    writeJsonResponse(res, detalle ? 200 : 404, detalle || { error: 'No existe esa carga.' });
    return;
  }
  // Feriados de Parametría: la pantalla no deja elegir sábados, domingos ni feriados.
  const parametria = await parametriaStore.getParametria(rootDir);
  const { fechas: feriados } = conciliacionIbs.parseFeriados((parametria.calendario || {}).feriados);
  writeJsonResponse(res, 200, { cargas: await transfCaCc.historialCargas(rootDir), ultimaCarga: await transfCaCc.ultimaCarga(rootDir), feriados: [...feriados].sort() });
}

// GET /api/transf-ca-cc/reporte?dia=aaaa-mm-dd (vacío = todo el período): PDF de la
// última conciliación del usuario, como evidencia de auditoría. Se guarda una copia en
// files/reportes-ca-cc/ y su SHA-256 queda en el log de seguridad.
async function handleTransfCaCcReporteGet(parsedUrl, res, session) {
  const datos = transfCaCcUltima.get(session.username);
  if (!datos) {
    writeJsonResponse(res, 409, { error: 'Primero consultá IBS y conciliá (el reporte se arma con la última conciliación).' });
    return;
  }
  const dia = parsedUrl.searchParams.get('dia') || '';
  if (dia && (!/^\d{4}-\d{2}-\d{2}$/.test(dia) || dia < datos.rango.desde || dia >= datos.rango.hasta)) {
    writeJsonResponse(res, 400, { error: 'El día no está en el período de la última conciliación.' });
    return;
  }
  const r = generarReporteCaCc({ datos, dia, usuario: session.username, ahora: new Date() });
  const dir = path.join(filesDir, 'reportes-ca-cc');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, r.nombre), r.buffer);
  securityStore.writeSecurityLog(logsDir, `REPORTE CA->CC '${r.nombre}' generado por '${session.username}' (SHA-256 PDF ${r.sha256}, SHA-256 datos ${r.huellaDatos})`);
  res.writeHead(200, {
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="${r.nombre}"`,
    'Content-Length': r.buffer.length,
    'X-Reporte-Sha256': r.sha256,
    'X-Reporte-Nombre': r.nombre,
  });
  res.end(r.buffer);
}

// GET /api/transf-ca-cc/historia?desde=aaaa-mm-dd&hasta=aaaa-mm-dd (inclusive): días ya
// conciliados, sin volver a consultar IBS.
async function handleTransfCaCcHistoriaGet(parsedUrl, res) {
  const desde = parsedUrl.searchParams.get('desde') || '';
  const hasta = parsedUrl.searchParams.get('hasta') || '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || !/^\d{4}-\d{2}-\d{2}$/.test(hasta)) {
    writeJsonResponse(res, 400, { error: 'Indicá desde y hasta (aaaa-mm-dd).' });
    return;
  }
  try {
    writeJsonResponse(res, 200, { dias: await transfCaCc.historia(rootDir, desde, hasta) });
  } catch (err) {
    writeJsonResponse(res, 500, { error: `No se pudo leer la historia (¿se creó la tabla transf_ca_cc_dias?): ${err.message}` });
  }
}

// GET /api/transf-ca-cc/datos?desde=aaaa-mm-dd&hasta=aaaa-mm-dd (hasta exclusiva):
// ejecuta las dos consultas de IBS, lee BankService de la base y devuelve todo
// clasificado para el dashboard.
async function handleTransfCaCcDatosGet(parsedUrl, res, session) {
  const hoy = formatDateOnly(new Date());
  const desde = parsedUrl.searchParams.get('desde') || transfCaCc.sumarDias(hoy, -1);
  const hasta = parsedUrl.searchParams.get('hasta') || transfCaCc.sumarDias(hoy, 1);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || !/^\d{4}-\d{2}-\d{2}$/.test(hasta) || desde >= hasta) {
    writeJsonResponse(res, 400, { error: 'Rango inválido: desde y hasta (exclusiva) en formato aaaa-mm-dd, con desde anterior a hasta.' });
    return;
  }
  const parametria = await parametriaStore.getParametria(rootDir);
  try {
    const datos = await transfCaCc.obtenerDatos({
      rootDir,
      querySybase: (sql) => sybaseClient.querySybase(parametria.sybase, sql),
      desde,
      hasta,
      ahora: formatLocal(new Date()),
      feriados: conciliacionIbs.parseFeriados((parametria.calendario || {}).feriados).fechas,
    });
    transfCaCcUltima.set(session.username, datos);
    try {
      const dias = await transfCaCc.guardarDias(rootDir, datos, session.username);
      datos.avisos.push(`Historia: se guardó el resultado de ${dias} día(s).`);
    } catch (err) {
      datos.avisos.push(`No se pudo guardar la historia de los días conciliados (¿se creó la tabla transf_ca_cc_dias?): ${err.message}`);
    }
    securityStore.writeSecurityLog(logsDir, `CONCILIACION CA->CC ${desde}..${hasta} consultada por '${session.username}': ${datos.movimientos.length} movimientos IBS, ${datos.pendientes.length} pendientes, ${datos.operaciones.length} operaciones BankService, ${datos.excepciones.length} excepciones`);
    writeJsonResponse(res, 200, datos);
  } catch (err) {
    writeJsonResponse(res, 502, { error: `No se pudieron obtener los datos: ${err.message}` });
  }
}

// --- Conciliación FX -------------------------------------------------------------

// POST /api/fx/bankservice { archivos: [{ nombre, contenido }] }: carga de las órdenes
// de FX de BankService (una transacción por archivo; un archivo ya cargado no se procesa).
async function handleFxCargaPost(req, res, session) {
  const { validos, error } = archivosBankServiceDelPedido(await readJsonBody(req));
  if (error || validos.length === 0) {
    writeJsonResponse(res, 400, { error: error || 'Elegí al menos un archivo de FX de BankService.' });
    return;
  }
  const resultados = await fx.cargar(rootDir, validos, session.username, formatLocal(new Date()));
  for (const r of resultados) {
    securityStore.writeSecurityLog(
      logsDir,
      `BANKSERVICE FX '${r.nombre}' por '${session.username}': ` +
        (r.error ? `error: ${r.error}` : r.yaCargado ? 'archivo ya cargado' : `${r.insertadas} insertadas, ${r.actualizadas} actualizadas, ${r.sinCambios} sin cambios, ${r.rechazadas} rechazadas, ${r.conflictos.length} conflictos`)
    );
  }
  writeJsonResponse(res, 200, { resultados });
}

// GET /api/fx/cargas[?id=N]: historial de cargas, o rechazos y conflictos de una.
async function handleFxCargasGet(parsedUrl, res) {
  const id = parsedUrl.searchParams.get('id');
  try {
    if (id) {
      const detalle = await fx.detalleCarga(rootDir, Number(id));
      writeJsonResponse(res, detalle ? 200 : 404, detalle || { error: 'No existe esa carga.' });
      return;
    }
    const parametria = await parametriaStore.getParametria(rootDir);
    const { fechas: feriados } = conciliacionIbs.parseFeriados((parametria.calendario || {}).feriados);
    writeJsonResponse(res, 200, { cargas: await fx.historialCargas(rootDir), ultimaCarga: await fx.ultimaCarga(rootDir), feriados: [...feriados].sort() });
  } catch (err) {
    writeJsonResponse(res, 500, { error: `No se pudieron leer las cargas de FX (¿se crearon las tablas fx_*?): ${err.message}` });
  }
}

// GET /api/fx/reporte?dia=aaaa-mm-dd: PDF de la última conciliación FX del usuario. Se
// guarda una copia en files/reportes-fx/ y su SHA-256 queda en el log de seguridad.
async function handleFxReporteGet(parsedUrl, res, session) {
  const datos = fxUltima.get(session.username);
  if (!datos) {
    writeJsonResponse(res, 409, { error: 'Primero conciliá (el reporte se arma con la última conciliación).' });
    return;
  }
  const dia = parsedUrl.searchParams.get('dia') || datos.rango.desde;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dia) || dia < datos.rango.desde || dia >= datos.rango.hasta) {
    writeJsonResponse(res, 400, { error: 'El día no es el de la última conciliación.' });
    return;
  }
  const r = generarReporteFx({ datos, dia, usuario: session.username, ahora: new Date() });
  const dir = path.join(filesDir, 'reportes-fx');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, r.nombre), r.buffer);
  securityStore.writeSecurityLog(logsDir, `REPORTE FX '${r.nombre}' generado por '${session.username}' (SHA-256 PDF ${r.sha256}, SHA-256 datos ${r.huellaDatos})`);
  res.writeHead(200, {
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="${r.nombre}"`,
    'Content-Length': r.buffer.length,
    'X-Reporte-Sha256': r.sha256,
    'X-Reporte-Nombre': r.nombre,
  });
  res.end(r.buffer);
}

// GET /api/fx/historia?desde=aaaa-mm-dd&hasta=aaaa-mm-dd (inclusive): días ya conciliados.
async function handleFxHistoriaGet(parsedUrl, res) {
  const desde = parsedUrl.searchParams.get('desde') || '';
  const hasta = parsedUrl.searchParams.get('hasta') || '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || !/^\d{4}-\d{2}-\d{2}$/.test(hasta)) {
    writeJsonResponse(res, 400, { error: 'Indicá desde y hasta (aaaa-mm-dd).' });
    return;
  }
  try {
    writeJsonResponse(res, 200, { dias: await fx.historia(rootDir, desde, hasta) });
  } catch (err) {
    writeJsonResponse(res, 500, { error: `No se pudo leer la historia (¿se creó la tabla fx_dias?): ${err.message}` });
  }
}

// GET /api/fx/datos?desde=aaaa-mm-dd&hasta=aaaa-mm-dd (hasta exclusiva, un día): consulta
// IBS (25001 a 25012 y débitos pendientes), lee las órdenes de FX de la base y devuelve
// todo clasificado para el dashboard.
async function handleFxDatosGet(parsedUrl, res, session) {
  const hoy = formatDateOnly(new Date());
  const desde = parsedUrl.searchParams.get('desde') || fx.sumarDias(hoy, -1);
  const hasta = parsedUrl.searchParams.get('hasta') || fx.sumarDias(desde, 1);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || !/^\d{4}-\d{2}-\d{2}$/.test(hasta) || desde >= hasta) {
    writeJsonResponse(res, 400, { error: 'Rango inválido: desde y hasta (exclusiva) en formato aaaa-mm-dd, con desde anterior a hasta.' });
    return;
  }
  const parametria = await parametriaStore.getParametria(rootDir);
  try {
    const datos = await fx.obtenerDatos({
      rootDir,
      querySybase: (sql) => sybaseClient.querySybase(parametria.sybase, sql),
      desde,
      hasta,
      ahora: formatLocal(new Date()),
      feriados: conciliacionIbs.parseFeriados((parametria.calendario || {}).feriados).fechas,
    });
    fxUltima.set(session.username, datos);
    try {
      const dias = await fx.guardarDias(rootDir, datos, session.username);
      datos.avisos.push(`Historia: se guardó el resultado de ${dias} día(s).`);
    } catch (err) {
      datos.avisos.push(`No se pudo guardar la historia de los días conciliados (¿se creó la tabla fx_dias?): ${err.message}`);
    }
    securityStore.writeSecurityLog(logsDir, `CONCILIACION FX ${desde}..${hasta} consultada por '${session.username}': ${datos.movimientos.length} movimientos IBS, ${datos.pendientes.length} pendientes, ${datos.ordenes.length} órdenes BankService, ${datos.excepciones.length} excepciones`);
    writeJsonResponse(res, 200, datos);
  } catch (err) {
    writeJsonResponse(res, 502, { error: `No se pudieron obtener los datos: ${err.message}` });
  }
}

// --- Informe de movimientos pendientes --------------------------------------------

// GET /api/informe-pendientes: débitos pendientes de IBS de los códigos de
// movimiento de Parametría, con el documento del cliente y si la cuenta tiene saldo.
async function handleInformePendientesGet(res, session) {
  let movimientos;
  try {
    movimientos = await informePendientes.getMovimientos(rootDir);
  } catch (err) {
    writeJsonResponse(res, 500, { error: `No se pudieron leer los códigos de movimiento (¿se creó la tabla informe_pendientes_movimientos?): ${err.message}` });
    return;
  }
  const parametria = await parametriaStore.getParametria(rootDir);
  try {
    const datos = await informePendientes.generar({
      rootDir,
      querySybase: (sql) => sybaseClient.querySybase(parametria.sybase, sql),
      ahora: formatLocal(new Date()),
      movimientos,
    });
    const r = datos.resumen;
    securityStore.writeSecurityLog(logsDir, `INFORME PENDIENTES por '${session.username}': ${r.total.n} pendientes (${r.conSaldo.n} con saldo, ${r.sinSaldo.n} sin saldo)`);
    writeJsonResponse(res, 200, datos);
  } catch (err) {
    writeJsonResponse(res, 502, { error: `No se pudo generar el informe: ${err.message}` });
  }
}

// GET / POST /api/informe-pendientes/movimientos: códigos de movimiento del informe
// (Parametría, solo admin). POST { movimientos: [{ movcod, descripcion }] } reemplaza la lista.
async function handleInformePendientesMovimientos(req, res, session, method) {
  if (!securityStore.testRoleCanManageParametria(session.role)) {
    writeJsonResponse(res, 403, { error: 'No tenés permiso para editar la parametría.' });
    return;
  }
  try {
    if (method === 'GET') {
      writeJsonResponse(res, 200, { movimientos: await informePendientes.getMovimientos(rootDir) });
      return;
    }
    const payload = await readJsonBody(req);
    const movimientos = await informePendientes.saveMovimientos(rootDir, payload.movimientos, session.username, formatLocal(new Date()));
    securityStore.writeSecurityLog(logsDir, `PARAMETRIA informe de pendientes modificada por '${session.username}': ${movimientos.map((m) => m.movcod).join(', ')}`);
    writeJsonResponse(res, 200, { movimientos });
  } catch (err) {
    writeJsonResponse(res, /inválido|repetido|Formato/.test(err.message) ? 400 : 500, { error: err.message });
  }
}

// POST /api/conciliacion/ibs { fecha: yyyy-MM-dd, tipo?: 'altas' | 'pagos',
// contenido?: <CSV del extracto de IBS> } — cruza las altas (o los pagos) de
// Plazo Fijo de ese día contra los movimientos de IBS (ver conciliacionIbs.js)
// y devuelve resumen, totales y diferencias para el panel "Conciliación con
// IBS". Sin "contenido", los movimientos se consultan directo en Sybase.
// Para "pagos", la fecha es la de proceso bancaria (= vencimiento de los PF
// que se pagan ese día, ver conciliarPagosPf).
async function handleConciliacionIbsPost(req, res, session) {
  const payload = await readJsonBody(req);
  const fecha = String(payload.fecha || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) {
    writeJsonResponse(res, 400, { error: 'Fecha inválida (formato yyyy-MM-dd).' });
    return;
  }
  const tipo = payload.tipo === 'pagos' ? 'pagos' : payload.tipo === 'transferencias' ? 'transferencias' : 'altas';
  const contenido = String(payload.contenido || '');
  const parametria = await parametriaStore.getParametria(rootDir);

  if (tipo === 'transferencias') {
    await handleConciliacionTransferencias(res, session, payload, fecha, contenido, parametria);
    return;
  }

  let pagoConfig = null;
  if (tipo === 'pagos') {
    try {
      pagoConfig = conciliacionIbs.getPagoPfConfig(parametria);
    } catch (err) {
      writeJsonResponse(res, err.statusCode || 500, { error: err.message });
      return;
    }
  }

  let ibsLines;
  let origen;
  if (contenido.trim()) {
    ibsLines = parseCsvText(contenido.replace(/^\uFEFF/, ''));
    origen = 'archivo';
  } else {
    try {
      const query = tipo === 'pagos'
        ? conciliacionIbs.buildIbsPagosPfQuery(fecha, pagoConfig)
        : conciliacionIbs.buildIbsAltasPfQuery(fecha);
      ibsLines = conciliacionIbs.ibsRowsToLines(await sybaseClient.querySybase(parametria.sybase, query));
    } catch (err) {
      writeJsonResponse(res, 502, { error: `No se pudo consultar IBS (Sybase): ${err.message}` });
      return;
    }
    origen = 'consulta directa a IBS';
  }

  let resultado;
  try {
    if (tipo === 'pagos') {
      const operaciones = await processedOperationsStore.getOperacionesPorVencimiento(rootDir, formatDMY(fecha));
      resultado = conciliacionIbs.conciliarPagosPf(operaciones, ibsLines, fecha, pagoConfig, {
        rechazados: readPagosRechazadosDelDia(fecha, operaciones),
      });
    } else {
      const altas = await processedOperationsStore.getAltasDelDia(rootDir, fecha);
      resultado = conciliacionIbs.conciliarAltasPf(altas, ibsLines, fecha, { rechazados: readAltasRechazadasDelDia(fecha, altas) });
    }
    resultado.origen = origen;
  } catch (err) {
    if (err.statusCode === 400) {
      writeJsonResponse(res, 400, { error: err.message });
      return;
    }
    throw err;
  }
  const r = resultado.resumen;
  const detalle = tipo === 'pagos'
    ? `${r.pagosOk}/${r.pagadosApicore} pagos OK, ${r.pagosConDiferencias} con diferencias, ${r.pagadosEnIbsNoApicore} pagados en IBS sin marcar, ${r.soloEnIbs} solo en IBS, ${r.rechazadosApicore} rechazados en ApiCore (${r.rechazadosEnIbs} figuran en IBS)`
    : `${r.altasOk}/${r.altasApicore} OK, ${r.altasConDiferencias} con diferencias, ${r.soloEnIbs} solo en IBS, ${r.rechazadosApicore} rechazados en ApiCore (${r.rechazadosEnIbs} figuran en IBS)`;
  securityStore.writeSecurityLog(
    logsDir,
    `CONCILIACION IBS ${tipo} PF ${fecha} (${origen}) por '${session.username}': ${detalle}`
  );
  writeJsonResponse(res, 200, resultado);
}

const CONCILIACION_TRANSFERENCIAS_MAX_DIAS = 31;

// Transferencias DEBIN: cruza las filas de dbn_consulta ejecutadas entre
// fecha y payload.hasta (yyyy-MM-dd, inclusive) contra los débitos de IBS
// (28600 mismo titular / 28601 terceros, ver conciliarTransferencias). El
// período de IBS va hasta el próximo día hábil de "hasta" según el calendario
// de feriados de Parametría; los débitos de ese período que no corresponden a
// ninguna transferencia del rango se buscan en dbn_consulta (sin límite de
// fecha) para explicar los de transferencias de otros días.
async function handleConciliacionTransferencias(res, session, payload, desde, contenido, parametria) {
  const hasta = String(payload.hasta || desde);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(hasta) || hasta < desde) {
    writeJsonResponse(res, 400, { error: 'El rango de fechas es inválido (Hasta no puede ser anterior a Desde).' });
    return;
  }
  const dias = Math.round((Date.parse(`${hasta}T00:00:00Z`) - Date.parse(`${desde}T00:00:00Z`)) / 86400000) + 1;
  if (dias > CONCILIACION_TRANSFERENCIAS_MAX_DIAS) {
    writeJsonResponse(res, 400, { error: `El rango no puede superar ${CONCILIACION_TRANSFERENCIAS_MAX_DIAS} días (pediste ${dias}).` });
    return;
  }

  const { fechas: feriados, invalidos } = conciliacionIbs.parseFeriados((parametria.calendario || {}).feriados);
  const hastaEsperado = conciliacionIbs.proximoDiaHabil(hasta, feriados);

  let ibsLines;
  let origen;
  if (contenido.trim()) {
    ibsLines = parseCsvText(contenido.replace(/^\uFEFF/, ''));
    origen = 'archivo';
  } else {
    try {
      ibsLines = conciliacionIbs.ibsRowsToLines(
        await sybaseClient.querySybase(parametria.sybase, conciliacionIbs.buildIbsTransferenciasQuery(desde, hastaEsperado)),
        { conConcod: true }
      );
    } catch (err) {
      writeJsonResponse(res, 502, { error: `No se pudo consultar IBS (Sybase): ${err.message}` });
      return;
    }
    origen = 'consulta directa a IBS';
  }

  // Débitos pendientes de IBS (tgl_deb_pendientes): explican las transferencias
  // realizadas que todavía no tienen su débito. Solo con la consulta directa; si
  // falla no frena la conciliación.
  let debitosPendientes = [];
  const avisosPendientes = [];
  if (contenido.trim()) {
    avisosPendientes.push('Con un archivo no se consultan los débitos pendientes de IBS: una transferencia realizada sin débito puede tener un débito pendiente.');
  } else {
    try {
      debitosPendientes = conciliacionIbs.leerDebitosPendientes(
        await sybaseClient.querySybase(parametria.sybase, conciliacionIbs.buildIbsDebitosPendientesQuery())
      );
    } catch (err) {
      avisosPendientes.push(`No se pudieron consultar los débitos pendientes de IBS (${err.message}): una transferencia realizada sin débito puede estar pendiente.`);
    }
  }
  // Saldo disponible de las cuentas con débitos pendientes: pendiente con o sin saldo.
  let saldosPendientes = null;
  if (debitosPendientes.length > 0) {
    try {
      saldosPendientes = await saldosCuentas.consultarSaldos((q) => sybaseClient.querySybase(parametria.sybase, q), debitosPendientes);
    } catch (err) {
      avisosPendientes.push(`No se pudo consultar el saldo de las cuentas con débitos pendientes (${err.message}): no se sabe si tienen saldo.`);
    }
  }

  const apiRows = await debinOutputStore.getConsultaRowsEntre(rootDir, desde, hasta);

  // Débitos imputados en días posteriores al período: para las transferencias
  // realizadas que no tienen débito en el extracto, se busca en IBS hasta hoy.
  // Solo con la consulta directa; si falla no frena la conciliación.
  let movimientosPosteriores = new Map();
  const hoyIso = formatDateOnly(new Date());
  if (!contenido.trim() && hastaEsperado < hoyIso) {
    try {
      const candidatos = conciliacionIbs.comprobantesSinDebitoIbs(apiRows, ibsLines, desde, hastaEsperado);
      if (candidatos.length > 0) {
        const lineasPosteriores = conciliacionIbs.ibsRowsToLines(
          await sybaseClient.querySybase(parametria.sybase, conciliacionIbs.buildIbsMovimientosPosterioresQuery(desde, hoyIso, candidatos))
        );
        movimientosPosteriores = conciliacionIbs.leerIbsTransferencias(lineasPosteriores, desde, hoyIso).grupos;
      }
    } catch (err) {
      avisosPendientes.push(`No se pudieron buscar los débitos imputados en fechas posteriores (${err.message}): una transferencia sin débito puede haberse debitado días después.`);
    }
  }
  let resultado;
  try {
    const enRango = new Set(apiRows.map((r) => String(r.id_comprobante || '').trim()));
    const faltantes = conciliacionIbs.comprobantesIbsTransferencias(ibsLines, desde, hastaEsperado).filter((c) => !enRango.has(c));
    const otrasFechas = new Map();
    for (const r of await debinOutputStore.getConsultaRowsPorComprobante(rootDir, faltantes)) {
      const c = String(r.id_comprobante || '').trim();
      if (!otrasFechas.has(c)) otrasFechas.set(c, []);
      otrasFechas.get(c).push(r);
    }
    resultado = conciliacionIbs.conciliarTransferencias(apiRows, ibsLines, {
      desde,
      hasta,
      hoy: formatDateOnly(new Date()),
      feriados,
      feriadosInvalidos: invalidos,
      otrasFechas,
      rechazadosArchivo: readTransferenciasRechazadasArchivo(desde, hasta, apiRows),
      debitosPendientes,
      saldos: saldosPendientes,
      movimientosPosteriores,
      avisos: avisosPendientes,
    });
  } catch (err) {
    if (err.statusCode === 400) {
      writeJsonResponse(res, 400, { error: err.message });
      return;
    }
    throw err;
  }
  resultado.origen = origen;
  const r = resultado.resumen;
  securityStore.writeSecurityLog(
    logsDir,
    `CONCILIACION IBS transferencias ${desde}..${hasta} (${origen}) por '${session.username}': ${r.transferenciasOk}/${r.realizadasApicore} OK, ${r.transferenciasConDiferencias} con diferencias, ${r.pendientes} pendientes, ${r.soloEnIbs} solo en IBS, ${r.rechazadosApicore} rechazados en ApiCore (${r.rechazadosEnIbs} figuran en IBS)`
  );
  writeJsonResponse(res, 200, resultado);
}

// yyyy-MM-dd -> dd/MM/yyyy (formato en que operaciones_procesadas guarda fecha_vencimiento).
function formatDMY(fechaISO) {
  const [y, m, d] = fechaISO.split('-');
  return `${d}/${m}/${y}`;
}

function handleOutputFileContentGet(parsedUrl, res, session) {
  const name = parsedUrl.searchParams.get('name') || '';
  if (!OUTPUT_FILE_NAME_PATTERN.test(name)) {
    writeJsonResponse(res, 400, { error: 'Nombre de archivo inválido.' });
    return;
  }
  const filePath = path.join(filesDir, name);
  if (!fs.existsSync(filePath)) {
    writeJsonResponse(res, 404, { error: 'No se encontró el archivo.' });
    return;
  }
  const content = fs.readFileSync(filePath, 'utf8');
  securityStore.writeSecurityLog(logsDir, `ARCHIVO DE SALIDA '${name}' descargado por '${session.username}'`);
  writeJsonResponse(res, 200, { name, content });
}

// Logs de ejecución (logs/http/, un archivo por corrida — ver
// generateRunLogFileName/writeHttpLog en flowEngine.js): detalle de
// request/response de cada step de cada flow corrido. No hay un listado
// propio de esto (ver handleOutputFilesGet más abajo, que ya arma una fila
// por corrida leyendo esta misma carpeta) — solo queda el endpoint de
// contenido, para el botón "Descargar log" de "Archivos de salida".
const HTTP_LOG_SUBDIR = 'http';
const HTTP_LOG_FILE_NAME_PATTERN = new RegExp(`^${flowEngine.RUN_ID_PATTERN.source.slice(1, -1)}\\.log$`);

function handleHttpLogContentGet(parsedUrl, res, session) {
  const name = parsedUrl.searchParams.get('name') || '';
  if (!HTTP_LOG_FILE_NAME_PATTERN.test(name)) {
    writeJsonResponse(res, 400, { error: 'Nombre de archivo inválido.' });
    return;
  }
  const filePath = path.join(logsDir, HTTP_LOG_SUBDIR, name);
  if (!fs.existsSync(filePath)) {
    writeJsonResponse(res, 404, { error: 'No se encontró el archivo.' });
    return;
  }
  const content = fs.readFileSync(filePath, 'utf8');
  securityStore.writeSecurityLog(logsDir, `LOG DE EJECUCIÓN '${name}' visto por '${session.username}'`);
  writeJsonResponse(res, 200, { name, content });
}

// Buscador de "Certificado cliente (TLS mutuo)" en el diálogo de Perfil: solo
// lista lo que hay adentro de certsBaseDir (nunca fuera de ahí, ni aunque el
// query param intente escapar con ../ o una ruta absoluta — se valida
// comparando la ruta ya resuelta, no el texto que llega). Mismo permiso que
// Parametría: no es algo que un rol "operador" deba poder usar.
function handleCertsBrowseGet(parsedUrl, res, session) {
  if (!securityStore.testRoleCanManageParametria(session.role)) {
    writeJsonResponse(res, 403, { error: 'No tenés permiso para explorar archivos del servidor.' });
    return;
  }

  const relPath = parsedUrl.searchParams.get('path') || '';
  const baseResolved = path.resolve(certsBaseDir);
  const targetResolved = path.resolve(certsBaseDir, relPath);
  if (targetResolved !== baseResolved && !targetResolved.startsWith(baseResolved + path.sep)) {
    writeJsonResponse(res, 400, { error: 'Ruta inválida.' });
    return;
  }

  if (!fs.existsSync(targetResolved)) {
    writeJsonResponse(res, 200, { basePath: baseResolved, currentPath: relPath, currentFullPath: targetResolved, entries: [] });
    return;
  }
  if (!fs.statSync(targetResolved).isDirectory()) {
    writeJsonResponse(res, 400, { error: 'La ruta no es una carpeta.' });
    return;
  }

  const entries = fs
    .readdirSync(targetResolved, { withFileTypes: true })
    .map((dirent) => ({ name: dirent.name, isDirectory: dirent.isDirectory() }))
    .sort((a, b) => (a.isDirectory !== b.isDirectory ? (a.isDirectory ? -1 : 1) : a.name.localeCompare(b.name)));

  writeJsonResponse(res, 200, { basePath: baseResolved, currentPath: relPath, currentFullPath: targetResolved, entries });
}

async function handleCheckOperations(req, res, session) {
  const payload = await readJsonBody(req);
  const operations = (payload.operations || []).map((op) => ({
    cuit: String(op.cuit),
    numeroComprobante: String(op.numeroComprobante),
  }));
  const duplicates = await processedOperationsStore.findDuplicateOperations(rootDir, operations);
  if (duplicates.length > 0) {
    const detalle = duplicates.map((d) => `cuit='${d.cuit}' comprobante='${d.numeroComprobante}'`).join('; ');
    securityStore.writeSecurityLog(
      logsDir,
      `OPERACIONES DUPLICADAS DETECTADAS: ${duplicates.length} por '${session.username}' (bloqueadas, no se ejecutan) -> ${detalle}`
    );
  }
  writeJsonResponse(res, 200, { duplicates });
}

function normalizarOperacionPf(op) {
  return {
    cuit: String(op.cuit),
    numeroComprobante: String(op.numeroComprobante),
    idMensaje: String(op.idMensaje),
    cajaAhorro: op.cajaAhorro != null ? String(op.cajaAhorro) : '',
    importeNeto: op.importeNeto != null ? String(op.importeNeto) : '',
    fechaVencimiento: op.fechaVencimiento != null ? String(op.fechaVencimiento) : '',
    tipoCircuito: op.tipoCircuito != null ? String(op.tipoCircuito) : '',
    pfPagado: !!op.pfPagado,
    apellidoNombre: op.apellidoNombre != null ? String(op.apellidoNombre) : '',
    monto: op.monto != null ? String(op.monto) : '',
    plazo: op.plazo != null ? String(op.plazo) : '',
    operacion: op.operacion != null ? String(op.operacion) : '',
    tna: op.tna != null ? String(op.tna) : '',
    tem: op.tem != null ? String(op.tem) : '',
    montoCapital: op.montoCapital != null ? String(op.montoCapital) : '',
    montoInteres: op.montoInteres != null ? String(op.montoInteres) : '',
    otros: op.otros != null ? String(op.otros) : '',
  };
}

async function handleRegisterOperations(req, res, session) {
  const payload = await readJsonBody(req);
  const operations = (payload.operations || []).map((op) => ({
    cuit: String(op.cuit),
    numeroComprobante: String(op.numeroComprobante),
    idMensaje: String(op.idMensaje),
    cajaAhorro: op.cajaAhorro != null ? String(op.cajaAhorro) : '',
    importeNeto: op.importeNeto != null ? String(op.importeNeto) : '',
    fechaVencimiento: op.fechaVencimiento != null ? String(op.fechaVencimiento) : '',
    tipoCircuito: op.tipoCircuito != null ? String(op.tipoCircuito) : '',
    pfPagado: !!op.pfPagado,
    apellidoNombre: op.apellidoNombre != null ? String(op.apellidoNombre) : '',
    monto: op.monto != null ? String(op.monto) : '',
    plazo: op.plazo != null ? String(op.plazo) : '',
    operacion: op.operacion != null ? String(op.operacion) : '',
    tna: op.tna != null ? String(op.tna) : '',
  }));
  if (operations.length > 0) {
    await processedOperationsStore.addProcessedOperations(rootDir, operations, session.username);
    securityStore.writeSecurityLog(logsDir, `OPERACIONES REGISTRADAS: ${operations.length} por '${session.username}' (antiduplicado)`);
  }
  writeJsonResponse(res, 200, { ok: true, registered: operations.length });
}

// Antiduplicado de "Transferencia DEBIN - File" (mismo criterio que
// /api/check-operations para Plazo Fijo): pares (debitoCuit, idComprobante)
// que ya tienen una transferencia realizada en dbn_consulta.
async function handleCheckTransferencias(req, res, session) {
  const payload = await readJsonBody(req);
  const transferencias = (payload.transferencias || []).map((t) => ({
    debitoCuit: String(t.debitoCuit || '').trim(),
    idComprobante: String(t.idComprobante || '').trim(),
  }));
  const duplicates = await debinOutputStore.findTransferenciasRealizadas(rootDir, transferencias);
  if (duplicates.length > 0) {
    const detalle = duplicates.map((d) => `cuit='${d.debitoCuit}' comprobante='${d.idComprobante}'`).join('; ');
    securityStore.writeSecurityLog(
      logsDir,
      `TRANSFERENCIAS DUPLICADAS DETECTADAS: ${duplicates.length} por '${session.username}' (bloqueadas, no se ejecutan) -> ${detalle}`
    );
  }
  writeJsonResponse(res, 200, { duplicates });
}

// Registro en dbn_consulta de cada transferencia apenas se hace (o se
// rechaza), sin esperar al final del archivo — ver upsertDbnConsultaRecords.
async function handleDbnConsultaRowsPost(req, res, session) {
  const payload = await readJsonBody(req);
  const rows = Array.isArray(payload.rows) ? payload.rows.filter((r) => r && typeof r === 'object') : [];
  await debinOutputStore.upsertDbnConsultaRecords(rootDir, rows, session.username);
  writeJsonResponse(res, 200, { ok: true, registered: rows.length });
}

// "Consulta DEBIN" manual: guarda en dbn_consulta el estado que devolvió
// Nova-Link para esa operación (las transferencias que quedaron sin estado de
// acreditación). Sin filas con ese id_operacion no hace nada.
async function handleDbnConsultaEstadoPost(req, res, session) {
  const payload = await readJsonBody(req);
  const idOperacion = String(payload.idOperacion || '').trim();
  const campos = payload.campos && typeof payload.campos === 'object' && !Array.isArray(payload.campos) ? payload.campos : null;
  if (!idOperacion || !campos) {
    writeJsonResponse(res, 400, { error: 'Falta idOperacion o campos.' });
    return;
  }
  const { actualizadas } = await debinOutputStore.updateConsultaEstadoPorOperacion(rootDir, idOperacion, campos);
  if (actualizadas > 0) {
    securityStore.writeSecurityLog(
      logsDir,
      `CONSULTA DEBIN '${idOperacion}' por '${session.username}': estado '${campos.estadoCodigo || ''}' guardado en ${actualizadas} transferencia(s)`
    );
  }
  writeJsonResponse(res, 200, { ok: true, actualizadas, estadoCodigo: campos.estadoCodigo || '', estadoDescripcion: campos.estadoDescripcion || '' });
}

// La "fecha de hoy" para "Pago de Plazo Fijos" no es la fecha del sistema
// operativo del servidor: tiene que ser la fecha de PROCESO del banco
// (tabla tgl_fechaproceso en Sybase), que puede no coincidir con el
// calendario (ej. mientras no cerró el batch de fin de día). Se pide a los
// 3 sistemas relacionados (3 = Cuenta Corriente, 4 = Plazo Fijo, 5 = Caja
// de Ahorro) en la sucursal 1, estado 10 — si no están los 3 en ese estado,
// o sus fechas no coinciden entre sí, no hay una única fecha de proceso
// confiable todavía: se corta acá (mejor no mostrar nada que mostrar una
// lista de plazos fijos con la fecha equivocada). CONVERT(..., 103) fuerza
// dd/mm/yyyy sin hora, sea cual sea el dateformat/idioma de la sesión de
// Sybase — mismo formato en el que queda guardado fecha_vencimiento en
// operaciones_procesadas (ver formatDateOnlyDMY en dateUtil.js, que ya no
// se usa para esto: antes se tomaba la fecha del sistema operativo).
const FECHA_PROCESO_QUERY =
  'SELECT sistcod, CONVERT(CHAR(10), fecproceso, 103) AS fecproceso FROM tgl_fechaproceso WHERE sistcod IN (3, 4, 5) AND succod = 1 AND estado = 10';

// Alta de Plazo Fijos - File: antes de procesar el archivo (ver runFlowFromCsv en
// wwwroot/app.js). Mismo requisito de rol que /api/run.
// Alta de Plazo Fijos - File: débitos pendientes de las Cajas de Ahorro del archivo
// (ver lib/pfDebitosPendientes.js: se cargan en una tabla temporal de MariaDB, se
// cruzan con las cuentas del archivo y la tabla se elimina al terminar). Mismo
// requisito de rol que /api/run.
async function handlePfDebitosPendientesPost(req, res, session) {
  if (!securityStore.testRoleCanRunFlow(session.role)) {
    writeJsonResponse(res, 403, { error: `Tu rol ('${session.role}') no tiene permiso para ejecutar flows.` });
    return;
  }
  const payload = await readJsonBody(req);
  const cuentas = Array.isArray(payload.cuentas) ? payload.cuentas.map(String) : [];
  const parametria = await parametriaStore.getParametria(rootDir);
  try {
    const r = await pfDebitosPendientes.comparar({
      rootDir,
      querySybase: (sql) => sybaseClient.querySybase(parametria.sybase, sql),
      cuentas,
    });
    securityStore.writeSecurityLog(
      logsDir,
      `ALTA PF: débitos pendientes consultados por '${session.username}': ${r.pendientesSybase} en Sybase, ${Object.keys(r.porCuenta).length} de ${r.cuentasArchivo} Caja(s) de Ahorro del archivo con pendientes`
    );
    writeJsonResponse(res, 200, r);
  } catch (err) {
    writeJsonResponse(res, 502, { error: `No se pudieron consultar los débitos pendientes: ${err.message}` });
  }
}

// --- Corridas de archivo en el servidor ------------------------------------------
// "Alta de Plazo Fijos - File" y "Transferencia DEBIN - File" se procesan acá, en
// segundo plano (ver lib/corridaCsv.js): la pantalla sube el archivo, recibe un id y
// consulta el avance. Un refresco o cerrar la pestaña no corta la corrida. Las
// corridas viven en memoria: un reinicio del servicio corta la que esté en curso (lo
// ya hecho queda registrado fila por fila, así que volver a subir el archivo saltea
// esas filas).
const corridas = new Map();
let corridaSeq = 0;
const CORRIDA_RETENCION_MS = 24 * 60 * 60 * 1000;

function crearDependenciasCorrida(c, perfil, parametria) {
  const flows = flowStore.getFlows(flowsDir);
  const flowPorNombre = (nombre) => {
    const f = flows.find((x) => x.name === nombre);
    if (!f) throw new Error(`Flow '${nombre}' no encontrado.`);
    return f;
  };
  const querySybase = (sql) => sybaseClient.querySybase(parametria.sybase, sql);
  return {
    runFlow: async (nombre, inputs, runLogFileName) => {
      const flowObj = flowPorNombre(nombre);
      const valores = {};
      for (const [k, v] of Object.entries(inputs || {})) valores[k] = String(v);
      const { log, runLogFileName: usado } = await flowEngine.invokeFlow(perfil, flowObj, valores, logsDir, parametria, runLogFileName, c.usuario);
      const ok = log.filter((e) => e.status === 'Success').length;
      securityStore.writeSecurityLog(
        logsDir,
        `EJECUCIÓN flow='${flowObj.name}' perfil='${perfil.name}' usuario='${c.usuario}' rol='${c.rol}' pasos_ok=${ok} pasos_error=${log.length - ok} (corrida ${c.id})`
      );
      return { log, runLogFileName: usado };
    },
    sistemasAbiertos: () => sistemasAbiertos.consultar(querySybase),
    debitosPendientes: async (cuentas) => {
      const r = await pfDebitosPendientes.comparar({ rootDir, querySybase, cuentas });
      securityStore.writeSecurityLog(
        logsDir,
        `ALTA PF: débitos pendientes consultados por '${c.usuario}': ${r.pendientesSybase} en Sybase, ${Object.keys(r.porCuenta).length} de ${r.cuentasArchivo} Caja(s) de Ahorro del archivo con pendientes (corrida ${c.id})`
      );
      return r;
    },
    duplicadosPf: async (ops) => {
      const dup = await processedOperationsStore.findDuplicateOperations(rootDir, ops);
      if (dup.length > 0) {
        securityStore.writeSecurityLog(logsDir, `OPERACIONES DUPLICADAS DETECTADAS: ${dup.length} por '${c.usuario}' (bloqueadas, no se ejecutan) -> ${dup.map((x) => `cuit='${x.cuit}' comprobante='${x.numeroComprobante}'`).join('; ')}`);
      }
      return dup;
    },
    duplicadosDebin: async (trans) => {
      const dup = await debinOutputStore.findTransferenciasRealizadas(rootDir, trans);
      if (dup.length > 0) {
        securityStore.writeSecurityLog(logsDir, `TRANSFERENCIAS DUPLICADAS DETECTADAS: ${dup.length} por '${c.usuario}' (bloqueadas, no se ejecutan) -> ${dup.map((x) => `cuit='${x.debitoCuit}' comprobante='${x.idComprobante}'`).join('; ')}`);
      }
      return dup;
    },
    limitesDebin: (cuits) => calcularLimitesDebin(cuits),
    registrarOperaciones: async (ops) => {
      const operations = ops.map(normalizarOperacionPf);
      await processedOperationsStore.addProcessedOperations(rootDir, operations, c.usuario);
      securityStore.writeSecurityLog(logsDir, `OPERACIONES REGISTRADAS: ${operations.length} por '${c.usuario}' (antiduplicado, corrida ${c.id})`);
    },
    registrarDbnConsulta: (rows) => debinOutputStore.upsertDbnConsultaRecords(rootDir, rows, c.usuario),
    appendOutput: async (runId, variant, header, line) => agregarLineaSalida(runId, variant, header, line, c.usuario),
    guardarOutput: async (runId, variant, content) => guardarArchivoSalida(runId, variant, content, c.usuario),
    registrarDbnConsultaArchivo: (content) => debinOutputStore.addDbnConsultaRows(rootDir, content, c.usuario),
    appendRunSummary: async (runLogFileName, summary) => flowEngine.appendRunSummary(logsDir, runLogFileName, summary),
    nuevoRunLogFileName: (flowObj) => flowEngine.generateRunLogFileName(flowObj),
    nuevoRunId: (flowName) => flowEngine.generateRunId({ name: flowName }),
    // Ajuste de conciliación FX
    querySybase,
    ajustesHechos: (claves) => ajustesConciliacionStore.ajustesHechos(rootDir, claves),
    // Cliente (CUIT y nombre) de las órdenes de BankService FX por comprobante.
    clientesFx: async (comprobantes) => {
      const mapa = new Map();
      for (let i = 0; i < comprobantes.length; i += 500) {
        const lote = comprobantes.slice(i, i + 500);
        const filas = await mariadb.query(
          rootDir,
          `SELECT TRIM(LEADING '0' FROM comprobante) AS comprobante, customer_cuit, customer_nombre FROM fx_ordenes WHERE TRIM(LEADING '0' FROM comprobante) IN (${lote.map(() => '?').join(', ')})`,
          lote
        );
        for (const f of filas) mapa.set(String(f.comprobante), { cuit: String(f.customer_cuit || ''), nombre: String(f.customer_nombre || '') });
      }
      return mapa;
    },
    registrarAjuste: async (r) => {
      await ajustesConciliacionStore.registrarAjuste(rootDir, r, c.usuario);
      securityStore.writeSecurityLog(logsDir, `AJUSTE DE CONCILIACIÓN por '${c.usuario}': ${r.movcod} comprobante ${r.comprobante} cuenta ${r.cuenta} ${r.moneda} ${r.importe} (corrida ${c.id})`);
    },
  };
}

// Lo que ve la pantalla de una corrida (sin el contenido del archivo). "desde": a
// partir de qué entrada del log mandar (para no reenviar todo en cada consulta).
function vistaCorrida(c, desde = null) {
  const vista = {
    id: c.id, flowName: c.flow.name, usuario: c.usuario, fileName: c.fileName, estado: c.estado,
    iniciada: c.iniciada, finalizada: c.finalizada || null, total: c.total || 0, procesadas: c.procesadas || 0,
    filasOk: c.filasOk || 0, filasError: c.filasError || 0, duplicadas: c.duplicadas || 0, texto: c.texto || '', avisos: c.avisos || [],
    stepCounts: c.stepCounts || null, contraasientoCounts: c.contraasientoCounts || null,
    archivos: c.archivos || null, logFileName: c.logFileName || null, logTotal: (c.log || []).length,
  };
  if (desde != null) vista.log = (c.log || []).slice(Math.max(0, desde));
  return vista;
}

function limpiarCorridasViejas() {
  const limite = Date.now() - CORRIDA_RETENCION_MS;
  for (const [id, c] of corridas) {
    if (c.estado !== 'en_curso' && (c.finalizada || 0) < limite) corridas.delete(id);
  }
}

async function handleCorridasPost(req, res, session) {
  if (!securityStore.testRoleCanRunFlow(session.role)) {
    writeJsonResponse(res, 403, { error: `Tu rol ('${session.role}') no tiene permiso para ejecutar flows.` });
    return;
  }
  const payload = await readJsonBody(req);
  const flows = flowStore.getFlows(flowsDir);
  const flow = flows.find((f) => f.name === payload.flowName) || null;
  if (!flow || ![...corridaCsv.FLOWS_SERVIDOR, ...ajusteConciliacion.FLOWS].includes(flow.name)) {
    writeJsonResponse(res, 400, { error: `El flow '${payload.flowName}' no se procesa como corrida en el servidor.` });
    return;
  }
  if (flow.grupo === 'ajustes' && !securityStore.testRoleCanRunAjustes(session.role)) {
    securityStore.writeSecurityLog(logsDir, `CORRIDA DENEGADA usuario='${session.username}' rol='${session.role}' flow='${flow.name}' (ajustes: solo admin)`);
    writeJsonResponse(res, 403, { error: 'Los ajustes solo los puede ejecutar el rol admin.' });
    return;
  }
  const profiles = await profileStore.getProfiles(rootDir);
  const eligePerfil = securityStore.testRoleCanManageProfiles(session.role);
  const perfil = eligePerfil ? profiles.find((p) => p.name === payload.profileName) || null : perfilPredeterminado(profiles);
  if (!perfil) {
    writeJsonResponse(res, 400, { error: eligePerfil ? `Perfil '${payload.profileName}' no encontrado.` : 'No hay un perfil de conexión predeterminado: pedile al administrador que marque uno.' });
    return;
  }
  const csvText = String(payload.csvText || '');
  if (!csvText.trim()) {
    writeJsonResponse(res, 400, { error: 'El archivo está vacío.' });
    return;
  }
  // Una sola corrida a la vez por flow: dos corridas simultáneas del mismo archivo
  // pasarían las dos el control de duplicados antes de registrar nada.
  const enCurso = [...corridas.values()].find((x) => x.estado === 'en_curso' && x.flow.name === flow.name);
  if (enCurso) {
    writeJsonResponse(res, 409, { error: `Ya hay una corrida de '${flow.name}' en curso (usuario ${enCurso.usuario}, archivo ${enCurso.fileName || 'sin nombre'}, fila ${enCurso.procesadas || 0} de ${enCurso.total || '?'}). Esperá a que termine.`, corrida: vistaCorrida(enCurso) });
    return;
  }
  limpiarCorridasViejas();
  const parametria = await parametriaStore.getParametria(rootDir);
  corridaSeq = (corridaSeq + 1) % 100000;
  const c = {
    id: `${Date.now()}-${corridaSeq}`, flow, usuario: session.username, rol: session.role,
    fileName: String(payload.fileName || '').slice(0, 255), csvText, estado: 'en_curso',
    iniciada: Date.now(), texto: 'Iniciando...', log: [], avisos: [],
  };
  corridas.set(c.id, c);
  securityStore.writeSecurityLog(logsDir, `CORRIDA ${c.id} iniciada por '${c.usuario}': flow='${flow.name}' archivo='${c.fileName}' perfil='${perfil.name}'`);
  const motor = ajusteConciliacion.FLOWS.includes(flow.name) ? ajusteConciliacion : corridaCsv;
  motor
    .ejecutar(c, crearDependenciasCorrida(c, perfil, parametria))
    .catch((err) => {
      c.estado = 'error';
      c.finalizada = Date.now();
      c.texto = `La corrida se cortó por un error: ${err.message}`;
    })
    .finally(() => {
      c.csvText = null;
      securityStore.writeSecurityLog(logsDir, `CORRIDA ${c.id} ${c.estado} (${c.procesadas || 0} de ${c.total || 0} filas): ${c.texto}`);
    });
  writeJsonResponse(res, 200, vistaCorrida(c, 0));
}

// GET /api/corridas: las corridas en curso y las terminadas en las últimas 24 h.
// GET /api/corridas?id=X&desde=N: una corrida, con el log desde la entrada N.
function handleCorridasGet(parsedUrl, res, session) {
  if (!securityStore.testRoleCanRunFlow(session.role)) {
    writeJsonResponse(res, 403, { error: `Tu rol ('${session.role}') no tiene permiso para ejecutar flows.` });
    return;
  }
  // Las corridas de ajustes solo las ve el admin.
  const visible = (c) => c.flow.grupo !== 'ajustes' || securityStore.testRoleCanRunAjustes(session.role);
  const id = parsedUrl.searchParams.get('id');
  if (id) {
    const c = corridas.get(id);
    if (!c || !visible(c)) {
      writeJsonResponse(res, 404, { error: 'Corrida no encontrada (puede haberse reiniciado el servicio).' });
      return;
    }
    const desde = Number(parsedUrl.searchParams.get('desde'));
    writeJsonResponse(res, 200, vistaCorrida(c, Number.isFinite(desde) ? desde : 0));
    return;
  }
  limpiarCorridasViejas();
  const lista = [...corridas.values()].filter(visible).sort((a, b) => b.iniciada - a.iniciada).map((c) => vistaCorrida(c));
  writeJsonResponse(res, 200, { corridas: lista });
}

async function handleSistemasAbiertosGet(res, session) {
  if (!securityStore.testRoleCanRunFlow(session.role)) {
    writeJsonResponse(res, 403, { error: `Tu rol ('${session.role}') no tiene permiso para ejecutar flows.` });
    return;
  }
  const parametria = await parametriaStore.getParametria(rootDir);
  try {
    writeJsonResponse(res, 200, await sistemasAbiertos.consultar((sql) => sybaseClient.querySybase(parametria.sybase, sql)));
  } catch (err) {
    writeJsonResponse(res, 502, { error: `No se pudo consultar el estado de los sistemas en Sybase: ${err.message}` });
  }
}

async function getFechaProcesoBancaria(parametria) {
  const rows = await sybaseClient.querySybase(parametria.sybase, FECHA_PROCESO_QUERY);
  if (rows.length !== 3) {
    throw new Error(
      `tgl_fechaproceso no tiene los 3 sistemas (3, 4 y 5) en succod=1 y estado=10 en este momento (hay ${rows.length}).`
    );
  }
  const fechas = rows.map((row) => String(row.fecproceso || '').trim());
  const distintas = [...new Set(fechas)];
  if (distintas.length !== 1) {
    throw new Error(`Las fechas de proceso de los sistemas 3/4/5 no coinciden entre sí (${fechas.join(', ')}).`);
  }
  return distintas[0];
}

// Flow "Pago de Plazo Fijos": lista de candidatos a pagar hoy (fecha_vencimiento
// = fecha de proceso bancaria, tipo_circuito = '0', pf_pagado = 0 — ver
// findOperationsToPay). Mismo requisito que /api/run: un rol sin permiso para
// ejecutar flows tampoco puede ver ni disparar esta lista (aunque en sí misma
// es de solo lectura, es el primer paso de una corrida que va a mover dinero
// real).
async function handlePlazosFijosAPagarGet(res, session) {
  if (!securityStore.testRoleCanRunFlow(session.role)) {
    writeJsonResponse(res, 403, { error: `Tu rol ('${session.role}') no tiene permiso para ejecutar flows.` });
    return;
  }

  const parametria = await parametriaStore.getParametria(rootDir);
  let fechaProceso;
  try {
    fechaProceso = await getFechaProcesoBancaria(parametria);
  } catch (err) {
    writeJsonResponse(res, 400, { error: `No se pudo obtener la fecha de proceso de Sybase: ${err.message}` });
    return;
  }

  const operations = await processedOperationsStore.findOperationsToPay(rootDir, fechaProceso);
  // fechaProcesoISO (yyyy-MM-dd, igual formato que {{nowDate}}) es la que el
  // cliente manda de vuelta como input "fechaProceso" al correr cada fila del
  // flow — FechaMovimiento/FechaNegocio del débito y el crédito tienen que
  // ser la fecha de PROCESO bancaria, no la del reloj del servidor (ver
  // Flows/pago-plazo-fijos.json).
  writeJsonResponse(res, 200, { fechaProceso, fechaProcesoISO: convertDMYToISO(fechaProceso), operaciones: operations });
}

// Límite diario de transferencias por CUIT origen, moneda y destinatario
// (Parametría > debin.limiteDiarioArs/UsdMismoCuit/Terceros, ver
// fetchTransferenciasLimite en wwwroot/app.js): UNA sola consulta con
// todos los CUIT origen del archivo antes de procesar ninguna fila.
// "limites.ARS.mismo/terceros" (e ídem USD) salen null si el campo de
// Parametría de esa combinación está vacío o no es un número positivo —
// en ese caso el cliente no bloquea nada ahí, mismo comportamiento que
// antes de este feature. Mismo requisito de rol que
// /api/plazos-fijos-a-pagar: es de solo lectura, pero es el primer paso de
// una corrida que va a mover dinero real.
async function handleTransferenciasLimiteGet(parsedUrl, res, session) {
  if (!securityStore.testRoleCanRunFlow(session.role)) {
    writeJsonResponse(res, 403, { error: `Tu rol ('${session.role}') no tiene permiso para ejecutar flows.` });
    return;
  }

  const cuits = (parsedUrl.searchParams.get('cuits') || '')
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);

  writeJsonResponse(res, 200, await calcularLimitesDebin(cuits));
}

// Límites diarios de Parametría y cuánto transfirió hoy cada CUIT origen, por moneda y
// destinatario (lo usan /api/transferencias-limite y las corridas en el servidor).
async function calcularLimitesDebin(cuits) {
  // 4 límites totalmente independientes (moneda × destinatario, ver
  // Parametría > "Límite diario de transferencias"): vacío/0/no numérico =
  // sin límite para esa combinación, no bloquea nada ahí.
  function limiteDe(raw) {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  const debin = (await parametriaStore.getParametria(rootDir)).debin || {};
  const limites = {
    ARS: { mismo: limiteDe(debin.limiteDiarioArsMismoCuit), terceros: limiteDe(debin.limiteDiarioArsTerceros) },
    USD: { mismo: limiteDe(debin.limiteDiarioUsdMismoCuit), terceros: limiteDe(debin.limiteDiarioUsdTerceros) },
  };

  const acumuladoMap = await debinOutputStore.getTransferidoHoyPorCuit(rootDir, cuits);
  const acumulado = {};
  for (const cuit of cuits) {
    acumulado[cuit] = {
      ARS: {
        mismo: acumuladoMap.get(debinOutputStore.transferidoHoyKey(cuit, 'ARS', 'mismo')) || 0,
        terceros: acumuladoMap.get(debinOutputStore.transferidoHoyKey(cuit, 'ARS', 'terceros')) || 0,
      },
      USD: {
        mismo: acumuladoMap.get(debinOutputStore.transferidoHoyKey(cuit, 'USD', 'mismo')) || 0,
        terceros: acumuladoMap.get(debinOutputStore.transferidoHoyKey(cuit, 'USD', 'terceros')) || 0,
      },
    };
  }
  return { limites, acumulado };
}

// Se llama al final de una corrida de "Pago de Plazo Fijos", solo con las
// operaciones cuyo débito en Caja de Ahorro Y crédito en Cuenta Corriente
// salieron bien (ver runPagoPlazoFijos en wwwroot/app.js) — acá no se vuelve
// a validar eso, se confía en lo que mandó el cliente (los movimientos
// bancarios en sí ya se hicieron vía /api/run, que sí valida el rol).
async function handlePlazosFijosPagadosPost(req, res, session) {
  const payload = await readJsonBody(req);
  const operations = (payload.operations || []).map((op) => ({
    cuit: String(op.cuit),
    numeroComprobante: String(op.numeroComprobante),
    idMensaje: op.idMensaje != null ? String(op.idMensaje) : '',
  }));
  if (operations.length > 0) {
    await processedOperationsStore.markOperationsPaid(rootDir, operations, session.username);
    securityStore.writeSecurityLog(logsDir, `PLAZOS FIJOS MARCADOS COMO PAGADOS: ${operations.length} por '${session.username}'`);
  }
  writeJsonResponse(res, 200, { ok: true, marked: operations.length });
}

async function handleParametriaGet(res, session) {
  if (!securityStore.testRoleCanManageParametria(session.role)) {
    writeJsonResponse(res, 403, { error: 'No tenés permiso para ver la parametría.' });
    return;
  }
  const parametria = await parametriaStore.getParametria(rootDir);
  // La contraseña de Sybase nunca sale del servidor en texto plano, ni siquiera
  // hacia la propia UI: el formulario la deja en blanco y el POST conserva la
  // guardada si no se manda una nueva.
  if (parametria.sybase) parametria.sybase.password = '';
  writeJsonResponse(res, 200, parametria);
}

async function handleParametriaPost(req, res, session) {
  if (!securityStore.testRoleCanManageParametria(session.role)) {
    writeJsonResponse(res, 403, { error: 'No tenés permiso para editar la parametría.' });
    return;
  }
  const incoming = await readJsonBody(req);
  if (incoming.sybase && !incoming.sybase.password) {
    const existing = await parametriaStore.getParametria(rootDir);
    if (existing.sybase) {
      incoming.sybase.password = existing.sybase.password;
    }
  }
  await parametriaStore.saveParametria(rootDir, incoming);
  writeJsonResponse(res, 200, { ok: true });
}

async function handleTestSybase(req, res, session) {
  if (!securityStore.testRoleCanManageParametria(session.role)) {
    writeJsonResponse(res, 403, { error: 'No tenés permiso para probar la conexión de Sybase.' });
    return;
  }
  const payload = await readJsonBody(req);
  let password = String(payload.password || '');
  if (!password) {
    const existing = await parametriaStore.getParametria(rootDir);
    if (existing.sybase) password = String(existing.sybase.password || '');
  }
  const result = await flowEngine.testSybaseConnection(String(payload.connectionString || ''), String(payload.usuario || ''), password);
  writeJsonResponse(res, 200, result);
}

async function handleTestToken(req, res, session) {
  if (rechazarSinPermisoPerfiles(res, session, 'probar token')) return;
  const payload = await readJsonBody(req);
  const profiles = await profileStore.getProfiles(rootDir);
  const selectedProfile = profiles.find((p) => p.name === payload.profileName) || null;

  if (!selectedProfile) {
    writeJsonResponse(res, 400, { ok: false, message: `Perfil '${payload.profileName}' no encontrado.` });
    return;
  }

  const result = await flowEngine.testTokenAcquisition(selectedProfile);
  writeJsonResponse(res, 200, result);
}

function serveStatic(pathname, res) {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const fullWwwRoot = path.resolve(wwwRoot);
  const fullFilePath = path.resolve(path.join(wwwRoot, relative));
  const wwwRootPrefix = fullWwwRoot.endsWith(path.sep) ? fullWwwRoot : fullWwwRoot + path.sep;

  if (
    fullFilePath.toLowerCase().startsWith(wwwRootPrefix.toLowerCase()) &&
    fs.existsSync(fullFilePath) &&
    fs.statSync(fullFilePath).isFile()
  ) {
    writeFileResponse(res, fullFilePath, getContentType(path.extname(fullFilePath)));
  } else {
    res.statusCode = 404;
    res.end();
  }
}

// --- Dispatcher ---------------------------------------------------------------

async function handleRequest(req, res) {
  try {
    const parsedUrl = new URL(req.url, 'http://localhost');
    const pathname = parsedUrl.pathname;
    const method = req.method;

    // Todo /api/* (salvo /api/login) requiere una sesión válida. Los archivos
    // estáticos siguen sin auth a propósito: si no, la pantalla de login no
    // tendría cómo cargar.
    const authRequired = pathname.startsWith('/api/') && pathname !== '/api/login';
    let session = null;
    if (authRequired) {
      session = await getAuthenticatedSession(req);
    }

    if (authRequired && !session) {
      writeJsonResponse(res, 401, { error: 'Sesión inválida o expirada. Iniciá sesión de nuevo.' });
      return;
    }
    // Rol 'conciliador': solo las rutas de las conciliaciones (ver securityStore).
    if (session && !securityStore.testRoleCanAccessApi(session.role, method, pathname)) {
      securityStore.writeSecurityLog(logsDir, `ACCESO DENEGADO usuario='${session.username}' rol='${session.role}' ${method} ${pathname}`);
      writeJsonResponse(res, 403, { error: `Tu rol ('${session.role}') solo puede usar las conciliaciones.` });
      return;
    }

    if (method === 'POST' && pathname === '/api/login') return void (await handleLogin(req, res));
    if (method === 'POST' && pathname === '/api/logout') {
      securityStore.removeSession(getBearerToken(req));
      writeJsonResponse(res, 200, { ok: true });
      return;
    }
    if (method === 'GET' && pathname === '/api/me') {
      writeJsonResponse(res, 200, {
        username: session.username,
        role: session.role,
        displayName: session.displayName,
        canManageUsers: securityStore.testRoleCanManageUsers(session.role),
        canManageParametria: securityStore.testRoleCanManageParametria(session.role),
        soloConciliaciones: securityStore.testRoleSoloConciliaciones(session.role),
        canManageProfiles: securityStore.testRoleCanManageProfiles(session.role),
      });
      return;
    }
    if (method === 'GET' && pathname === '/api/users') {
      if (!securityStore.testRoleCanManageUsers(session.role)) {
        writeJsonResponse(res, 403, { error: 'No tenés permiso para administrar usuarios.' });
      } else {
        writeJsonResponse(res, 200, await securityStore.getSecurityUsers(rootDir));
      }
      return;
    }
    if (method === 'POST' && pathname === '/api/users') return void (await handleUsersPost(req, res, session));
    if (method === 'DELETE' && pathname === '/api/users') return void (await handleUsersDelete(parsedUrl, res, session));
    if (method === 'GET' && pathname === '/api/security-config') {
      if (!securityStore.testRoleCanManageUsers(session.role)) {
        writeJsonResponse(res, 403, { error: 'No tenés permiso para administrar usuarios.' });
      } else {
        writeJsonResponse(res, 200, { ad: await securityStore.getAdConfig(rootDir) });
      }
      return;
    }
    if (method === 'POST' && pathname === '/api/security-config') return void (await handleSecurityConfigPost(req, res, session));
    if (method === 'GET' && pathname === '/api/profiles') {
      if (rechazarSinPermisoPerfiles(res, session, 'ver perfiles')) return;
      writeJsonResponse(res, 200, (await profileStore.getProfiles(rootDir)).map(getMaskedProfile));
      return;
    }
    if (method === 'POST' && pathname === '/api/profiles') return void (await handleProfilesPost(req, res, session));
    if (method === 'DELETE' && pathname === '/api/profiles') return void (await handleProfilesDelete(parsedUrl, res, session));
    if (method === 'GET' && pathname === '/api/flows') return void handleFlowsGet(res, session);
    if (method === 'POST' && pathname === '/api/run') return void (await handleRun(req, res, session));
    if (method === 'POST' && pathname === '/api/save-output') return void (await handleSaveOutput(req, res, session));
    if (method === 'POST' && pathname === '/api/append-output') return void (await handleAppendOutput(req, res, session));
    if (method === 'POST' && pathname === '/api/run-summary') return void (await handleRunSummaryPost(req, res, session));
    if (method === 'GET' && pathname === '/api/output-files') return void handleOutputFilesGet(res);
    if (method === 'GET' && pathname === '/api/dashboard') return void handleDashboardGet(parsedUrl, res);
    if (method === 'GET' && pathname === '/api/output-files/content') return void handleOutputFileContentGet(parsedUrl, res, session);
    if (method === 'GET' && pathname === '/api/dbn-consulta-dia') return void (await handleDbnConsultaDiaGet(parsedUrl, res, session));
    if (method === 'GET' && pathname === '/api/conciliacion') return void (await handleConciliacionGet(parsedUrl, res, session));
    if (method === 'POST' && pathname === '/api/conciliacion/ibs') return void (await handleConciliacionIbsPost(req, res, session));
    if (method === 'POST' && pathname === '/api/transf-ca-cc/bankservice') return void (await handleTransfCaCcCargaPost(req, res, session));
    if (method === 'GET' && pathname === '/api/transf-ca-cc/cargas') return void (await handleTransfCaCcCargasGet(parsedUrl, res));
    if (method === 'GET' && pathname === '/api/transf-ca-cc/reporte') return void (await handleTransfCaCcReporteGet(parsedUrl, res, session));
    if (method === 'GET' && pathname === '/api/transf-ca-cc/historia') return void (await handleTransfCaCcHistoriaGet(parsedUrl, res));
    if (method === 'GET' && pathname === '/api/transf-ca-cc/datos') return void (await handleTransfCaCcDatosGet(parsedUrl, res, session));
    if (method === 'POST' && pathname === '/api/fx/bankservice') return void (await handleFxCargaPost(req, res, session));
    if (method === 'GET' && pathname === '/api/fx/cargas') return void (await handleFxCargasGet(parsedUrl, res));
    if (method === 'GET' && pathname === '/api/fx/reporte') return void (await handleFxReporteGet(parsedUrl, res, session));
    if (method === 'GET' && pathname === '/api/fx/historia') return void (await handleFxHistoriaGet(parsedUrl, res));
    if (method === 'GET' && pathname === '/api/fx/datos') return void (await handleFxDatosGet(parsedUrl, res, session));
    if (method === 'GET' && pathname === '/api/informe-pendientes') return void (await handleInformePendientesGet(res, session));
    if ((method === 'GET' || method === 'POST') && pathname === '/api/informe-pendientes/movimientos') return void (await handleInformePendientesMovimientos(req, res, session, method));
    if (method === 'GET' && pathname === '/api/http-logs/content') return void handleHttpLogContentGet(parsedUrl, res, session);
    if (method === 'GET' && pathname === '/api/certs-browse') return void handleCertsBrowseGet(parsedUrl, res, session);
    if (method === 'POST' && pathname === '/api/check-operations') return void (await handleCheckOperations(req, res, session));
    if (method === 'POST' && pathname === '/api/register-operations') return void (await handleRegisterOperations(req, res, session));
    if (method === 'POST' && pathname === '/api/check-transferencias') return void (await handleCheckTransferencias(req, res, session));
    if (method === 'POST' && pathname === '/api/dbn-consulta-rows') return void (await handleDbnConsultaRowsPost(req, res, session));
    if (method === 'POST' && pathname === '/api/dbn-consulta-estado') return void (await handleDbnConsultaEstadoPost(req, res, session));
    if (method === 'GET' && pathname === '/api/plazos-fijos-a-pagar') return void (await handlePlazosFijosAPagarGet(res, session));
    if (method === 'GET' && pathname === '/api/sistemas-abiertos') return void (await handleSistemasAbiertosGet(res, session));
    if (method === 'POST' && pathname === '/api/plazos-fijos/debitos-pendientes') return void (await handlePfDebitosPendientesPost(req, res, session));
    if (method === 'POST' && pathname === '/api/corridas') return void (await handleCorridasPost(req, res, session));
    if (method === 'GET' && pathname === '/api/corridas') return void handleCorridasGet(parsedUrl, res, session);
    if (method === 'GET' && pathname === '/api/transferencias-limite') return void (await handleTransferenciasLimiteGet(parsedUrl, res, session));
    if (method === 'POST' && pathname === '/api/plazos-fijos-pagados') return void (await handlePlazosFijosPagadosPost(req, res, session));
    if (method === 'GET' && pathname === '/api/parametria') return void (await handleParametriaGet(res, session));
    if (method === 'POST' && pathname === '/api/parametria') return void (await handleParametriaPost(req, res, session));
    if (method === 'POST' && pathname === '/api/test-sybase') return void (await handleTestSybase(req, res, session));
    if (method === 'POST' && pathname === '/api/test-token') return void (await handleTestToken(req, res, session));

    if (method === 'GET') {
      serveStatic(pathname, res);
      return;
    }

    res.statusCode = 404;
    res.end();
  } catch (err) {
    try {
      writeJsonResponse(res, 500, { error: err.message });
    } catch (innerErr) {
      // El cliente ya se había desconectado o la respuesta se cerró; no hay nada más para hacer.
    }
  }
}

const server = http.createServer((req, res) => {
  handleRequest(req, res);
});

server.listen(port, '127.0.0.1', () => {
  console.log(`ApiCore (Node.js) corriendo en http://localhost:${port}/ (Ctrl+C para detener)`);
});
