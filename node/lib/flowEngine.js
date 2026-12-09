'use strict';

// Ejecuta un flow: encadena requests HTTP sustituyendo variables ({{var}}) entre
// pasos. Port de modules/FlowEngine.psm1 — usa el fetch global de Node (18+) en
// vez de System.Net.Http.HttpClient. La conexión a Sybase para steps
// "type": "sql" vive en sybaseClient.js (ver el TODO ahí).

const fs = require('fs');
const path = require('path');
const https = require('https');
const { getJsonPathValue } = require('./jsonPath');
const { expandTemplate } = require('./variableSubstitution');
const { formatLocal, formatDateOnly, formatTimeOnly, formatCompact, formatCompactMillis, formatCompactDMY } = require('./dateUtil');
const sybaseClient = require('./sybaseClient');

// Cache de tokens OAuth2 en memoria, vive mientras viva el proceso — mismo
// criterio que $Global:TokenCache del lado PowerShell.
const tokenCache = new Map();

function writeHttpLog(logsDir, fileName, content) {
  if (!logsDir) return;
  try {
    const filePath = path.join(logsDir, fileName);
    const fileDir = path.dirname(filePath);
    if (!fs.existsSync(fileDir)) fs.mkdirSync(fileDir, { recursive: true });
    fs.appendFileSync(filePath, `${content}\n`, 'utf8');
  } catch (err) {
    // Un problema de logging (disco lleno, permisos) nunca debe romper la ejecución del flow.
  }
}

// Un archivo de log por proceso (cada llamada real a invokeFlow — una
// corrida manual, o una fila de un CSV, que puede llegar a ser cientos de
// llamadas seguidas) en vez de todo mezclado en un único http.log: así se
// puede encontrar el request/response de UNA operación puntual sin tener
// que grepear un archivo compartido que crece para siempre. Todos los steps
// de una misma corrida (ej. los 3 steps de una fila de "Alta de Plazo Fijos
// - File") van al mismo archivo — el nombre se genera una sola vez por
// invokeFlow y se pasa a cada step. El contador de módulo (además del
// timestamp con milisegundos) evita colisiones si dos corridas arrancan en
// el mismo milisegundo (backend Node.js: I/O asíncrono, puede haber más de
// una corriendo a la vez).
let runLogCounter = 0;

// Mismo algoritmo de slug en todos lados (acá y en wwwroot/app.js, para el
// nombre de los archivos de salida) — si difieren, un log y sus archivos de
// salida terminan con nombres que no matchean.
function flowNameSlug(flowName) {
  return (
    String(flowName || 'flow')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'flow'
  );
}

// logAlias (opcional, en el JSON del flow): nombre corto para el log/archivos
// de salida en vez del slug automático del name completo — ver "Alta-PF" en
// Flows/plazo-fijo-cocos-files-sql.json. A diferencia de flowNameSlug, NO se
// fuerza a minúscula (se muestra tal cual se escribió en el flow), solo se
// sanean los caracteres que no serían válidos en un nombre de archivo.
function flowLogName(flowObj) {
  const alias = flowObj && flowObj.logAlias ? String(flowObj.logAlias).trim() : '';
  if (!alias) return flowNameSlug(flowObj && flowObj.name);
  const sanitized = alias.replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return sanitized || flowNameSlug(flowObj && flowObj.name);
}

// runId: ddMMyyyyHHmmss + contador de módulo (evita colisiones si dos
// corridas arrancan en el mismo segundo) + nombre del flow (logAlias si lo
// tiene, si no el slug automático del name) — es el mismo identificador que
// se usa para nombrar tanto el log (logs/http/<runId>.log) como los
// archivos de salida (files/<runId>.csv / <runId>-error.csv, ver
// handleSaveOutput en server.js): comparten nombre a propósito, así se
// encuentran entre sí sin tener que parsear contenido de ningún archivo.
function generateRunId(flowObj) {
  runLogCounter = (runLogCounter + 1) % 10000;
  const name = flowLogName(flowObj);
  const timestamp = formatCompactDMY(new Date());
  const counter = String(runLogCounter).padStart(4, '0');
  return `${timestamp}${counter}-${name}`;
}

function generateRunLogFileName(flowObj) {
  return `http/${generateRunId(flowObj)}.log`;
}

// Formato exacto de generateRunLogFileName — valida un runLogFileName que el
// cliente manda para reusar en varias llamadas seguidas de /api/run (ver
// invokeFlow) antes de confiarlo como nombre de archivo: sin esto, un valor
// cualquiera llegado por JSON del cliente podría intentar escribir fuera de
// logsDir/http/.
// Solo la parte "runId" (sin el prefijo http/ ni la extensión .log) —
// reusado por server.js para validar el mismo runId cuando llega en el
// nombre de un archivo de salida (ver handleSaveOutput/OUTPUT_FILE_NAME_PATTERN).
const RUN_ID_PATTERN = /^\d{18}-[A-Za-z0-9-]+$/;
const RUN_LOG_FILE_NAME_PATTERN = new RegExp(`^http/${RUN_ID_PATTERN.source.slice(1, -1)}\\.log$`);

// Línea de resumen que el cliente pide anexar al final de un log de corrida
// (POST /api/run-summary), una sola vez, cuando termina de procesar un CSV
// completo y ya sabe qué archivos quedaron guardados en files/ (ver
// saveOutputFiles en wwwroot/app.js) — así "Archivos de salida" puede armar
// una fila por corrida (hora + usuario + flow + qué descargar) leyendo un
// solo log, sin necesitar una tabla nueva en MariaDB. Una sola línea
// pipe-separated en vez de un bloque de varias líneas: más fácil de
// parsear de vuelta con una sola regex (ver parseRunSummary).
function appendRunSummary(logsDir, runLogFileName, summary) {
  if (!RUN_LOG_FILE_NAME_PATTERN.test(runLogFileName)) {
    throw new Error(`Nombre de log inválido: '${runLogFileName}'.`);
  }
  const line = [
    `>>> RESUMEN [${formatLocal(new Date(), true)}]`,
    `Flow=${summary.flowName || '?'}`,
    `Usuario=${summary.username || '?'}`,
    `ArchivoOK=${summary.okFileName || '(ninguno)'}`,
    `ArchivoError=${summary.errorFileName || '(ninguno)'}`,
    `PasosOk=${summary.pasosOk != null ? summary.pasosOk : '?'}`,
    `PasosError=${summary.pasosError != null ? summary.pasosError : '?'}`,
  ].join(' | ');
  writeHttpLog(logsDir, runLogFileName, `${line}\n---`);
}

// Contraparte de appendRunSummary: busca la ÚLTIMA línea ">>> RESUMEN" del
// contenido de un log (por si en algún momento se anexara más de una) y la
// devuelve como objeto — null si el log no tiene resumen (corridas de antes
// de este feature, o un log al que todavía no se le anexó porque el CSV
// sigue corriendo).
function parseRunSummary(logContent) {
  const matches = [...String(logContent || '').matchAll(
    /^>>> RESUMEN .*?\| Flow=(.*?) \| Usuario=(.*?) \| ArchivoOK=(.*?) \| ArchivoError=(.*?) \| PasosOk=(.*?) \| PasosError=(.*?)$/gm
  )];
  if (matches.length === 0) return null;
  const [, flowName, username, okFileName, errorFileName, pasosOk, pasosError] = matches[matches.length - 1];
  return {
    flowName,
    username,
    okFileName: okFileName === '(ninguno)' ? null : okFileName,
    errorFileName: errorFileName === '(ninguno)' ? null : errorFileName,
    pasosOk: pasosOk === '?' ? null : Number(pasosOk),
    pasosError: pasosError === '?' ? null : Number(pasosError),
  };
}

function getLoggableHeaderLines(headers, apiKeyHeaderName) {
  const lines = [];
  const apiKeyHeaderLower = apiKeyHeaderName ? String(apiKeyHeaderName).toLowerCase() : null;
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === 'authorization' || (apiKeyHeaderLower && name.toLowerCase() === apiKeyHeaderLower)) {
      lines.push(`${name}: ***REDACTED***`);
    } else {
      lines.push(`${name}: ${value}`);
    }
  }
  return lines.join('\n');
}

function buildTokenRequestBody(contentType, params) {
  if (contentType.toLowerCase() === 'application/json') {
    return { body: JSON.stringify(params), contentType: 'application/json' };
  }
  if (contentType.toLowerCase() === 'application/x-www-form-urlencoded') {
    return { body: new URLSearchParams(params).toString(), contentType };
  }
  // Content-Type no reconocido: se manda como key=value&key2=value2 sin encodear, tal cual.
  const raw = Object.entries(params)
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  return { body: raw, contentType };
}

// Perfiles con clientCertPfxPath (TLS mutuo — hoy, el único caso es el flow
// "Transferencia DEBIN" contra Nova-Link) no pueden usar el fetch global de
// Node: hace falta un agente https con el certificado cliente cargado, algo
// que fetch no expone directamente sin pasar por undici (no siempre
// disponible como módulo público según la versión de Node) — para ese caso
// puntual se arma el request a mano con el módulo https nativo, en vez de
// con fetch. Se usa un .pfx/.p12 (no un par cert+key en PEM) a propósito:
// es el único formato que también carga PowerShell 5.1/.NET Framework sin
// depender de X509Certificate2.CreateFromPemFile, que no existe ahí (solo
// en .NET 5+) — ver New-ProfileHttpClientHandler en modules/FlowEngine.psm1.
// Devuelve algo con la misma forma mínima que ya usa el resto del código de
// un Response de fetch (status + text()); el resto de los perfiles (sin
// clientCertPfxPath) siguen usando fetch tal cual.
function requestWithClientCert(url, options, profileObj) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== 'https:') {
      reject(new Error(`El perfil '${profileObj.name}' tiene certificado cliente configurado, pero la URL '${url}' no es https.`));
      return;
    }
    if (!fs.existsSync(profileObj.clientCertPfxPath)) {
      reject(new Error(`No se encontró el archivo de certificado '${profileObj.clientCertPfxPath}' del perfil '${profileObj.name}'.`));
      return;
    }

    const reqOptions = {
      method: options.method,
      headers: options.headers,
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || 443,
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      pfx: fs.readFileSync(profileObj.clientCertPfxPath),
      passphrase: profileObj.clientCertPassphrase || '',
    };

    const req = https.request(reqOptions, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          ok: res.statusCode >= 200 && res.statusCode < 300,
          text: async () => Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (options.body !== undefined && options.body !== null) req.write(options.body);
    req.end();
  });
}

// useClientCert lo decide el llamador (invokeHttpStep, cuando
// flowObj.authOverride === 'None' — hoy, únicamente los flows de
// Transferencia DEBIN contra Nova-Link), no simplemente si el perfil tiene
// clientCertPfxPath cargado. Antes se intentaba usar el certificado para
// CUALQUIER request de un perfil que lo tuviera configurado, incluida la
// obtención del token OAuth2 ("Probar token"), que no tiene nada que ver con
// Nova-Link/mTLS: si la contraseña del .pfx estaba mal o el archivo no era
// el correcto, "mac verify failure" (falla al verificar el MAC del PKCS#12
// con esa contraseña) rompía también pruebas y flows que ni siquiera
// necesitaban el certificado.
function doFetch(url, options, profileObj, useClientCert) {
  if (useClientCert && profileObj && profileObj.clientCertPfxPath) {
    return requestWithClientCert(url, options, profileObj);
  }
  return fetch(url, options);
}

async function getOrRefreshAccessToken(profileObj) {
  const now = Date.now();
  const cached = tokenCache.get(profileObj.name);
  if (cached && cached.expiresAtMs > now) {
    return cached.accessToken;
  }

  const variables = {
    clientId: String(profileObj.clientId || ''),
    clientSecret: String(profileObj.clientSecret || ''),
  };

  const tokenMethod = profileObj.tokenMethod || 'POST';
  const tokenBodyContentType = profileObj.tokenBodyContentType || 'application/x-www-form-urlencoded';
  const accessTokenPath = profileObj.tokenAccessTokenPath || 'access_token';
  const expiresInPath = profileObj.tokenExpiresInPath || 'expires_in';

  // Parámetros del body del token request: por default, el client_credentials
  // clásico. Un perfil puede pisar "tokenParams" para agregar/renombrar campos,
  // con placeholders {{clientId}}/{{clientSecret}}.
  let tokenParams = {
    grant_type: 'client_credentials',
    client_id: '{{clientId}}',
    client_secret: '{{clientSecret}}',
  };
  if (profileObj.tokenParams && typeof profileObj.tokenParams === 'object') {
    tokenParams = {};
    for (const [key, value] of Object.entries(profileObj.tokenParams)) {
      tokenParams[key] = String(value);
    }
  }

  const resolvedParams = {};
  for (const [key, value] of Object.entries(tokenParams)) {
    resolvedParams[key] = expandTemplate(value, variables);
  }

  const { body, contentType } = buildTokenRequestBody(tokenBodyContentType, resolvedParams);
  const headers = { 'Content-Type': contentType };
  if (profileObj.tokenHeaders && typeof profileObj.tokenHeaders === 'object') {
    for (const [name, value] of Object.entries(profileObj.tokenHeaders)) {
      if (name.toLowerCase() === 'content-type') continue;
      headers[name] = expandTemplate(String(value), variables);
    }
  }

  const methodUpper = String(tokenMethod).toUpperCase();
  const bodyAllowed = methodUpper !== 'GET' && methodUpper !== 'HEAD';
  const fetchOptions = { method: tokenMethod, headers };
  if (bodyAllowed) fetchOptions.body = body;

  // useClientCert = false: la obtención del token OAuth2 nunca necesita el
  // certificado cliente (es mTLS contra Nova-Link, un servidor distinto).
  const response = await doFetch(profileObj.tokenUrl, fetchOptions, profileObj, false);
  const responseBody = await response.text();

  if (!response.ok) {
    throw new Error(`No se pudo obtener el token OAuth2 en '${profileObj.tokenUrl}' (HTTP ${response.status}): ${responseBody}`);
  }

  const tokenJson = JSON.parse(responseBody);
  const accessToken = getJsonPathValue(tokenJson, accessTokenPath);
  if (accessToken === null || accessToken === undefined || String(accessToken) === '') {
    throw new Error(`La respuesta del endpoint de token no contiene un valor en '${accessTokenPath}'.`);
  }

  const expiresInRaw = getJsonPathValue(tokenJson, expiresInPath);
  let expiresIn = 300;
  if (expiresInRaw !== null && expiresInRaw !== undefined && String(expiresInRaw) !== '') {
    const parsed = parseInt(String(expiresInRaw), 10);
    if (!Number.isNaN(parsed)) expiresIn = parsed;
  }

  tokenCache.set(profileObj.name, {
    accessToken: String(accessToken),
    expiresAtMs: now + Math.max(30, expiresIn - 30) * 1000,
  });

  return String(accessToken);
}

async function addAuthHeader(headers, profileObj) {
  const authType = String(profileObj.authType || '').trim();
  if (authType === 'ApiKey') {
    headers[String(profileObj.apiKeyHeaderName)] = String(profileObj.apiKeyOrToken);
  } else if (authType === 'Bearer') {
    headers.Authorization = `Bearer ${profileObj.apiKeyOrToken}`;
  } else if (authType === 'OAuth2ClientCredentials') {
    const token = await getOrRefreshAccessToken(profileObj);
    const headerName = profileObj.tokenAuthHeaderName || 'Authorization';
    const headerFormat = profileObj.tokenAuthHeaderFormat || 'Bearer {{token}}';
    headers[headerName] = expandTemplate(headerFormat, { token });
  }
  // default 'None': sin header de autenticación.
}

function getParametriaVariables(parametria) {
  const variables = {};
  if (!parametria) return variables;

  if (parametria.cuentaCorriente) {
    variables.ctaCteCodigoCuenta = String(parametria.cuentaCorriente.codigoCuenta || '');
    variables.ctaCteCodigoSistema = String(parametria.cuentaCorriente.codigoSistema || '');
    variables.ctaCteTransaccionDebito = String(parametria.cuentaCorriente.transaccionDebito || '');
    variables.ctaCteTransaccionCredito = String(parametria.cuentaCorriente.transaccionCredito || '');
  }
  if (parametria.cajaDeAhorro) {
    variables.cajaAhorroCodigoSistema = String(parametria.cajaDeAhorro.codigoSistema || '');
    variables.cajaAhorroTransaccionCredito = String(parametria.cajaDeAhorro.transaccionCredito || '');
    variables.cajaAhorroTransaccionDebito = String(parametria.cajaDeAhorro.transaccionDebito || '');
  }
  if (parametria.plazoFijo) {
    variables.plazoFijoCodigoProducto = String(parametria.plazoFijo.codigoProducto || '');
    variables.plazoFijoCodigoMovimiento = String(parametria.plazoFijo.codigoMovimiento || '');
  }
  if (parametria.consultaCbu) {
    // Sin barra final a propósito — el step "Consultar CBU destino" (ver
    // Flows/transferencia-debin-files.json) arma la URL como
    // "{{consultaCbuBaseUrl}}/ConsultaCBU/{{creditoCbu}}".
    variables.consultaCbuBaseUrl = String(parametria.consultaCbu.baseUrl || '').replace(/\/+$/, '');
  }
  return variables;
}

// El usuario/contraseña de Sybase se resuelven acá, aparte de
// getParametriaVariables a propósito: si entraran al pool general de variables
// ({{sybaseUsuario}}/{{sybasePassword}}), un flow HTTP podría llegar a
// interpolarlos por error en un path/body/header y terminar logueando la
// contraseña en texto plano.
function getSybaseConnectionString(connectionStringTemplate, usuario, password) {
  if (!connectionStringTemplate || !connectionStringTemplate.trim()) {
    throw new Error('El connection string de Sybase está vacío en la Parametría.');
  }
  return expandTemplate(connectionStringTemplate, { usuario, password });
}

// Enmascara Pwd=.../Password=... para poder loguear el connection string sin
// exponer la contraseña real en el archivo de log de la corrida (logs/http/...).
function getRedactedSybaseConnectionString(connectionString) {
  if (!connectionString) return connectionString;
  return connectionString.replace(/(Pwd|Password)\s*=\s*[^;]*/gi, '$1=***REDACTED***');
}

async function testSybaseConnection(connectionStringTemplate, usuario, password) {
  const start = Date.now();
  try {
    getSybaseConnectionString(connectionStringTemplate, usuario, password);
  } catch (err) {
    return { ok: false, message: err.message, durationMs: Date.now() - start };
  }

  const result = await sybaseClient.testSybaseConnection({
    connectionString: connectionStringTemplate,
    usuario,
    password,
  });
  return { ok: result.ok, message: result.message, durationMs: Date.now() - start };
}

// Ejecuta un step de flow con "type": "sql". El resultado se envuelve como
// { "rows": [ {columna: valor, ...}, ... ] } y de ahí en más se trata
// exactamente igual que la respuesta JSON de un step HTTP: mismo mecanismo de
// extractVariables (getJsonPathValue, ej. "rows[0].saldo"), mismo límite de
// 200.000 caracteres para lo que se manda al navegador, mismo archivo de
// log por corrida (ver generateRunLogFileName).
async function invokeSqlStep(step, flowObj, variables, parametria, logsDir, runLogFileName, entry, stepStartedAt, username) {
  if (!parametria || !parametria.sybase) {
    throw new Error("No hay una conexión Sybase configurada en la Parametría (botón 'Parametría...' > Conexión Sybase).");
  }

  const queryText = expandTemplate(String(step.query || ''), variables);
  const connectionString = getSybaseConnectionString(
    String(parametria.sybase.connectionString || ''),
    String(parametria.sybase.usuario || ''),
    String(parametria.sybase.password || '')
  );
  const redactedConnectionString = getRedactedSybaseConnectionString(connectionString);

  entry.requestSummary = `SQL (Sybase): ${queryText}`;

  const requestLogText = [
    `>>> REQUEST [${formatLocal(new Date(), true)}] Flow=${flowObj.name} | Step=${step.name} (SQL) | Usuario=${username || '?'}`,
    `ConnectionString: ${redactedConnectionString}`,
    'Query:',
    queryText,
    '---',
  ].join('\n');
  // Igual que en un step HTTP: se loguea antes de ejecutar la consulta, así queda
  // registrada aunque la conexión nunca llegue a abrirse.
  writeHttpLog(logsDir, runLogFileName, requestLogText);

  const rows = await querySybaseRows(parametria.sybase, queryText);

  const responseBody = JSON.stringify({ rows }, null, 2);

  const responseLogText = [
    `<<< RESPONSE [${formatLocal(new Date(), true)}] Flow=${flowObj.name} | Step=${step.name} (SQL) | OK, ${rows.length} fila(s) (${Date.now() - stepStartedAt} ms)`,
    'Body:',
    responseBody,
    '---',
  ].join('\n');
  writeHttpLog(logsDir, runLogFileName, responseLogText);

  entry.httpStatusCode = null;
  entry.responseSummary = responseBody.length > 200000 ? `${responseBody.slice(0, 200000)}...` : responseBody;

  if (step.extractVariables) {
    const responseJson = JSON.parse(responseBody);
    for (const [name, jsonPath] of Object.entries(step.extractVariables)) {
      const extracted = getJsonPathValue(responseJson, jsonPath);
      if (extracted !== null && extracted !== undefined) {
        variables[name] = String(extracted);
      }
    }
  }

  // requireVariables (opcional): nombres de variables que este step tiene que
  // haber dejado seteadas (vía extractVariables) para que el step cuente como
  // exitoso — ver el comentario largo en modules/FlowEngine.psm1 (misma lógica).
  if (step.requireVariables) {
    for (const requiredName of [].concat(step.requireVariables)) {
      const value = variables[requiredName];
      if (value === undefined || value === null || String(value) === '') {
        throw new Error(
          `El step SQL no encontró un valor para la variable requerida '${requiredName}' (columna vacía o ausente en el resultado de la consulta).`
        );
      }
    }
  }

  entry.status = 'Success';
}

async function querySybaseRows(parametriaSybase, queryText) {
  return sybaseClient.querySybase(parametriaSybase, queryText);
}

// IBS (ServicioIBS, ej. RegistrarPlazoFijoCompleto) devuelve, para un error
// de regla de negocio (no una falla técnica), HTTP 500 con un body JSON
// tipo {"exceptionType":"Censys.Utilities.Exceptions.ExcepcionDeNegocio",
// "exceptionMessage":"51100: Se intenta ingresar un movimiento en un día no
// hábil", ...} — mismo patrón ya visto con otros códigos (ej. "125303:
// Cuenta inexistente..."). Usado por invokeHttpStep cuando el step opta vía
// extractBusinessExceptionMessage. Se saca el código numérico inicial
// ("51100: ") del mensaje porque no aporta nada al usuario que lee el
// archivo de error o el Dashboard — a diferencia de los rechazos de
// Nova-Link (failIfEquals), acá no hace falta matchear un literal exacto:
// el propio exceptionType ya dice "esto es un rechazo de negocio".
function extractIbsBusinessException(responseBody) {
  if (!responseBody || !responseBody.trim()) return null;
  let parsed;
  try {
    parsed = JSON.parse(responseBody);
  } catch (err) {
    return null;
  }
  if (!parsed || parsed.exceptionType !== 'Censys.Utilities.Exceptions.ExcepcionDeNegocio') return null;
  const message = typeof parsed.exceptionMessage === 'string' ? parsed.exceptionMessage.trim() : '';
  if (!message) return null;
  return message.replace(/^\d+:\s*/, '');
}

async function invokeHttpStep(step, flowObj, variables, profileObj, logsDir, runLogFileName, entry, stepStartedAt, username) {
  const stepPath = expandTemplate(step.pathTemplate, variables);
  let url;
  if (/^https?:\/\//i.test(stepPath)) {
    // pathTemplate puede ser una URL absoluta (http:// o https://) en vez de
    // un path relativo al perfil — para un step que llama a un servicio fijo
    // que no depende del perfil elegido (ej. ConsultaCBU de la billetera,
    // que siempre es el mismo host sin importar qué perfil de Nova-Link/
    // IBS-Link esté seleccionado). Sin esto, no había forma de pegarle a un
    // host distinto del que declara el perfil (baseUrl / baseUrlField).
    url = stepPath;
  } else {
    // Un flow puede pedir la URL base de otro campo del perfil en vez de
    // "baseUrl" (ej. "Transferencia DEBIN" usa "novaBaseUrl" — un mismo
    // perfil puede tener varias URLs, una por servidor, en vez de necesitar
    // un perfil por servidor). Sin baseUrlField, es el comportamiento de
    // siempre.
    const baseUrlFieldName = flowObj.baseUrlField || 'baseUrl';
    const baseUrl = String(profileObj[baseUrlFieldName] || '').replace(/\/+$/, '');
    if (!baseUrl) {
      // Sin esto, fetch tira "Failed to parse URL from /api/..." (porque la
      // URL queda relativa, sin protocolo ni host) — un mensaje que no dice
      // nada sobre la causa real: el perfil no tiene declarado el campo de
      // URL base que este flow necesita (baseUrl, o el que diga baseUrlField,
      // ej. novaBaseUrl para los flows de Transferencia DEBIN).
      throw new Error(
        `El perfil '${profileObj.name}' no tiene configurado el campo '${baseUrlFieldName}' — no se puede armar la URL para este flow.`
      );
    }
    const relativePath = String(stepPath || '').replace(/^\/+/, '');
    url = `${baseUrl}/${relativePath}`;
  }

  const headers = {};
  // Un flow puede pedir no mandar el header de autenticación del perfil
  // (flowObj.authOverride === 'None') — para un flow que se autentica de
  // otra forma (ej. TLS mutuo) y no debería intentar (ni depender de) el
  // mecanismo de auth que usan los demás flows de ese mismo perfil.
  if (flowObj.authOverride !== 'None') {
    await addAuthHeader(headers, profileObj);
  }

  let contentTypeFromHeaders = null;
  if (step.headers && typeof step.headers === 'object') {
    for (const [name, value] of Object.entries(step.headers)) {
      if (name.toLowerCase() === 'content-type') {
        contentTypeFromHeaders = String(value);
        continue;
      }
      headers[name] = expandTemplate(String(value), variables);
    }
  }

  const method = String(step.method || 'GET').toUpperCase();
  // GET/HEAD nunca llevan body: fetch (Node) tira "Request with GET/HEAD method
  // cannot have body" si se le asigna body en esos métodos — mismo espíritu de
  // la restricción que tenía HttpClient en Windows PowerShell 5.1.
  const methodAllowsBody = method !== 'GET' && method !== 'HEAD';

  let bodyText = null;
  if (methodAllowsBody && step.bodyTemplate) {
    bodyText = expandTemplate(step.bodyTemplate, variables);
    let contentType = 'application/json';
    if (contentTypeFromHeaders) contentType = contentTypeFromHeaders;
    if (step.bodyContentType) contentType = String(step.bodyContentType);

    // omitIfNull (opcional, array de nombres de campo): ver el comentario largo
    // en modules/FlowEngine.psm1 (misma lógica) — borra del JSON ya armado
    // cualquier campo de la lista que haya quedado en null.
    if (step.omitIfNull && contentType.toLowerCase() === 'application/json') {
      try {
        const bodyJson = JSON.parse(bodyText);
        for (const propName of [].concat(step.omitIfNull)) {
          if (Object.prototype.hasOwnProperty.call(bodyJson, propName) && bodyJson[propName] === null) {
            delete bodyJson[propName];
          }
        }
        bodyText = JSON.stringify(bodyJson);
      } catch (err) {
        // El bodyTemplate no resultó en JSON parseable; se manda tal cual, sin
        // aplicar omitIfNull.
      }
    }

    headers['Content-Type'] = contentType;
  }

  entry.requestSummary = `${step.method} ${url}`;

  const requestHeaderLines = getLoggableHeaderLines(headers, profileObj.apiKeyHeaderName);
  const requestLogText = [
    `>>> REQUEST [${formatLocal(new Date(), true)}] Flow=${flowObj.name} | Step=${step.name} | Usuario=${username || '?'}`,
    `${step.method} ${url}`,
    requestHeaderLines,
    'Body:',
    bodyText !== null ? bodyText : '(sin body)',
    '---',
  ].join('\n');
  // Se loguea antes de mandar el request: así queda un registro aunque la
  // respuesta nunca llegue (timeout, host inalcanzable, etc.).
  writeHttpLog(logsDir, runLogFileName, requestLogText);

  const fetchOptions = { method, headers };
  if (bodyText !== null) fetchOptions.body = bodyText;

  // useClientCert: solo cuando el flow declaró authOverride "None" (hoy,
  // únicamente los flows de Transferencia DEBIN contra Nova-Link) — así un
  // perfil con clientCertPfxPath mal configurado no rompe otros flows que ni
  // siquiera tocan Nova-Link (ej. Alta de Plazo Fijos - File). Un step
  // puntual puede pisarlo con "useClientCert": false (ej. ConsultaCBU de la
  // billetera, un host http:// aparte de Nova-Link que no espera ni acepta
  // el certificado cliente del perfil).
  const useClientCert = flowObj.authOverride === 'None' && step.useClientCert !== false;
  const response = await doFetch(url, fetchOptions, profileObj, useClientCert);
  const responseBody = await response.text();

  const responseLogText = [
    `<<< RESPONSE [${formatLocal(new Date(), true)}] Flow=${flowObj.name} | Step=${step.name} | HTTP ${response.status} (${Date.now() - stepStartedAt} ms)`,
    'Body:',
    responseBody,
    '---',
  ].join('\n');
  writeHttpLog(logsDir, runLogFileName, responseLogText);

  entry.httpStatusCode = response.status;
  // Se manda al navegador casi entera (hasta 200.000 caracteres) — ver
  // modules/FlowEngine.psm1 para el detalle de por qué. El archivo de log
  // de esta corrida (logs/http/...) siempre guarda el body entero.
  entry.responseSummary = responseBody.length > 200000 ? `${responseBody.slice(0, 200000)}...` : responseBody;

  const expectedStatus = step.expectedStatusCode ? Number(step.expectedStatusCode) : 200;

  if (response.status !== expectedStatus) {
    entry.status = 'Error';
    // extractBusinessExceptionMessage (opcional): IBS (ServicioIBS) devuelve,
    // para un error de regla de negocio (ej. "no se puede dar de alta un
    // movimiento en un día no hábil", o "la cuenta ingresada no pertenece al
    // cliente"), HTTP 500 con un body JSON reconocible (ver
    // extractIbsBusinessException) — a diferencia de Nova-Link (failIfEquals
    // más abajo), acá el rechazo SÍ coincide con un status inesperado, así
    // que si no se opta por esto el motivo guardado queda en el genérico
    // "Se esperaba HTTP 200 y se recibió HTTP 500", que no sirve para nada
    // en el archivo de error ni en el Dashboard. Un step que no declare esto
    // sigue con el mensaje genérico de siempre.
    const businessException = step.extractBusinessExceptionMessage ? extractIbsBusinessException(responseBody) : null;
    if (businessException) {
      entry.errorMessage = `IBS devolvió un error de negocio (HTTP ${response.status}): '${businessException}' — no un error de transporte.`;
      entry.isBusinessRejection = true;
      entry.businessRejectionMessage = businessException;
      const rejectionLogText = [
        `<<< ERROR [${formatLocal(new Date(), true)}] Flow=${flowObj.name} | Step=${step.name} | ${entry.errorMessage} (${Date.now() - stepStartedAt} ms)`,
        '---',
      ].join('\n');
      writeHttpLog(logsDir, runLogFileName, rejectionLogText);
    } else {
      entry.errorMessage = `Se esperaba HTTP ${expectedStatus} y se recibió HTTP ${response.status}.`;
    }
    return;
  }

  if (step.extractVariables && responseBody.trim()) {
    try {
      const responseJson = JSON.parse(responseBody);
      for (const [name, jsonPath] of Object.entries(step.extractVariables)) {
        const extracted = getJsonPathValue(responseJson, jsonPath);
        if (extracted !== null && extracted !== undefined) {
          variables[name] = String(extracted);
        }
      }
    } catch (err) {
      // La respuesta no era JSON parseable; se ignora la extracción de variables.
    }
  }

  // failIfEquals (opcional, array de pares [nombreVariable, valorLiteral]): el
  // step cuenta como fallido si esa variable extraída (recién asignada arriba)
  // coincide con el valor literal indicado — para un rechazo de negocio que
  // vuelve con HTTP 200 y por lo tanto no lo agarra el chequeo de
  // expectedStatusCode (ej. "Transferencia DEBIN": Nova-Link responde 200
  // con descripcionRespuesta="ERROR GENERAL GARANTIAS" cuando rechaza por
  // garantías, un rechazo real que a nivel HTTP es indistinguible de un
  // éxito).
  // failIfEquals (opcional, array de tuplas [nombreVariable, valorLiteral,
  // mensajeParaElCliente]): el step cuenta como fallido si esa variable
  // extraída (recién asignada arriba) coincide con el valor literal
  // indicado — para un rechazo de negocio que vuelve con HTTP 200 y por lo
  // tanto no lo agarra el chequeo de expectedStatusCode (ej. "Transferencia
  // DEBIN": Nova-Link responde 200 con descripcionRespuesta="ERROR GENERAL
  // GARANTIAS" o "No existe saldo para efectuar el debito", rechazos reales
  // que a nivel HTTP son indistinguibles de un éxito). mensajeParaElCliente
  // es el texto que el cliente vuelca en dbnconsulta-...csv (ver
  // isBusinessRejection/businessRejectionMessage en wwwroot/app.js) — si no
  // se manda, se usa el valor literal tal cual.
  if (step.failIfEquals) {
    for (const [name, literalValue, message] of step.failIfEquals) {
      const value = variables[name] !== undefined && variables[name] !== null ? String(variables[name]).trim() : '';
      if (value === String(literalValue)) {
        entry.status = 'Error';
        entry.errorMessage = `El campo '${name}' vino '${value}' — rechazo de negocio, no un error de transporte.`;
        entry.isBusinessRejection = true;
        entry.businessRejectionMessage = message || value;
        const rejectionLogText = [
          `<<< ERROR [${formatLocal(new Date(), true)}] Flow=${flowObj.name} | Step=${step.name} | ${entry.errorMessage} (${Date.now() - stepStartedAt} ms)`,
          '---',
        ].join('\n');
        writeHttpLog(logsDir, runLogFileName, rejectionLogText);
        return;
      }
    }
  }

  // failIfEmpty (opcional, array de tuplas [nombreVariable, mensajeSiNoHayMotivo,
  // variableConElMotivo]): el step cuenta como fallido si esa variable extraída
  // viene vacía — red de seguridad para respuestas HTTP 200 que en realidad son un
  // rechazo con un texto que todavía no está en failIfEquals (ej. "Transferencia
  // DEBIN": si Nova-Link no devuelve el id de la operación, no se creó ningún
  // DEBIN). El motivo que se muestra es el de variableConElMotivo (por ejemplo
  // "mensaje") si vino, o mensajeSiNoHayMotivo.
  if (step.failIfEmpty) {
    for (const [name, fallbackMessage, reasonName] of step.failIfEmpty) {
      const value = variables[name] !== undefined && variables[name] !== null ? String(variables[name]).trim() : '';
      if (value === '') {
        const reason = reasonName && variables[reasonName] ? String(variables[reasonName]).trim() : '';
        entry.status = 'Error';
        entry.errorMessage = `El campo '${name}' vino vacío — rechazo de negocio, no un error de transporte.${reason ? ` Motivo: ${reason}.` : ''}`;
        entry.isBusinessRejection = true;
        entry.businessRejectionMessage = reason || fallbackMessage;
        const rejectionLogText = [
          `<<< ERROR [${formatLocal(new Date(), true)}] Flow=${flowObj.name} | Step=${step.name} | ${entry.errorMessage} (${Date.now() - stepStartedAt} ms)`,
          '---',
        ].join('\n');
        writeHttpLog(logsDir, runLogFileName, rejectionLogText);
        return;
      }
    }
  }

  // requireVariablesEqual (opcional, array de pares [nombreA, nombreB]): el
  // step solo cuenta como exitoso si cada par de variables terminó con el
  // mismo valor (ej. ConsultaCBU de "Transferencia DEBIN - File": el titular
  // que devuelve la consulta tiene que ser el mismo CUIT destino del
  // archivo, antes de animarse a hacer la transferencia). Vacío de
  // cualquiera de los dos lados también cuenta como no-match.
  if (step.requireVariablesEqual) {
    for (const [nameA, nameB] of step.requireVariablesEqual) {
      const valueA = variables[nameA] !== undefined && variables[nameA] !== null ? String(variables[nameA]).trim() : '';
      const valueB = variables[nameB] !== undefined && variables[nameB] !== null ? String(variables[nameB]).trim() : '';
      if (!valueA || !valueB || valueA !== valueB) {
        entry.status = 'Error';
        entry.errorMessage = `El valor de '${nameA}' ('${valueA || '(vacío)'}') no coincide con '${nameB}' ('${valueB || '(vacío)'}').`;
        // Marca genérica (no solo para ConsultaCBU) para que el cliente pueda
        // distinguir este motivo puntual de falla de cualquier otro (HTTP
        // distinto de 200, excepción de red, etc.) sin tener que parsear
        // errorMessage — ver dbnconsulta-...csv en wwwroot/app.js, que
        // agrega una fila con este motivo cuando el CUIT destino no
        // coincide con el titular real del CBU.
        entry.isVariableMismatch = true;
        // Sin esto, el log de la corrida (logs/http/...) solo tenía el
        // REQUEST/RESPONSE de la consulta (con el titular adentro, sin
        // resaltar) — nada que diga en criollo por qué esta fila no siguió a
        // la transferencia. Mismo formato que el bloque ERROR de una
        // excepción, para que sea fácil de grepear.
        const mismatchLogText = [
          `<<< ERROR [${formatLocal(new Date(), true)}] Flow=${flowObj.name} | Step=${step.name} | ${entry.errorMessage} (${Date.now() - stepStartedAt} ms)`,
          '---',
        ].join('\n');
        writeHttpLog(logsDir, runLogFileName, mismatchLogText);
        return;
      }
    }
  }

  entry.status = 'Success';
}

async function invokeFlow(profileObj, flowObj, inputValues, logsDir, parametria, requestedLogFileName, username) {
  const now = new Date();
  // Variables de sistema disponibles en cualquier flow (ej. {{nowDate}} para una
  // FechaMovimiento/FechaNegocio que no debe pedirse al usuario), seguidas de los
  // valores de parametría. Un input del usuario con el mismo nombre pisa a ambos.
  const variables = {
    nowDate: formatDateOnly(now),
    nowDateTime: formatLocal(now),
    nowTime: formatTimeOnly(now),
    nowCompact: formatCompact(now),
    idMensajeGenerado: `PFC${formatCompactMillis(now)}`,
  };
  Object.assign(variables, getParametriaVariables(parametria));
  Object.assign(variables, inputValues);

  // Un solo archivo de log para TODOS los steps de esta corrida (ver
  // generateRunLogFileName) — se genera una sola vez acá, no por step. Si
  // el llamador manda un nombre de una corrida anterior de la misma carga
  // masiva (CSV) y es válido, se reusa en vez de generar uno nuevo — así
  // las N filas de un mismo archivo (ej. 5 plazos fijos en un solo archivo
  // subido) terminan en un solo log, no en uno por fila.
  const runLogFileName =
    requestedLogFileName && RUN_LOG_FILE_NAME_PATTERN.test(requestedLogFileName)
      ? requestedLogFileName
      : generateRunLogFileName(flowObj);

  const log = [];

  // Ejecuta un step (uno de flowObj.steps, o uno de onFailureSteps) y devuelve
  // su entry ya completo, con el mismo manejo de excepciones/log en los dos
  // casos.
  async function runStep(step) {
    const entry = {
      name: step.name,
      status: 'Running',
      requestSummary: null,
      responseSummary: null,
      httpStatusCode: null,
      durationMs: 0,
      errorMessage: null,
    };

    const stepStartedAt = Date.now();
    try {
      if (String(step.type || '').trim().toLowerCase() === 'sql') {
        await invokeSqlStep(step, flowObj, variables, parametria, logsDir, runLogFileName, entry, stepStartedAt, username);
      } else {
        await invokeHttpStep(step, flowObj, variables, profileObj, logsDir, runLogFileName, entry, stepStartedAt, username);
      }
    } catch (err) {
      entry.status = 'Error';
      entry.errorMessage = err.message;
      // Una excepción acá (cert mal configurado, conexión rechazada, timeout,
      // DNS, URL inválida, etc.) corta antes de recibir cualquier respuesta —
      // sin esto, el archivo de log de la corrida se queda solo con el bloque
      // REQUEST (o ni eso, si la excepción fue antes de mandar el request) y
      // no queda registrado en ningún lado POR QUÉ falló, aunque la UI sí
      // muestre el mensaje. Mismo archivo que el resto de los steps de esta
      // corrida (runLogFileName).
      const errorLogText = [
        `<<< ERROR [${formatLocal(new Date(), true)}] Flow=${flowObj.name} | Step=${step.name} | ${err.message} (${Date.now() - stepStartedAt} ms)`,
        '---',
      ].join('\n');
      writeHttpLog(logsDir, runLogFileName, errorLogText);
    } finally {
      entry.durationMs = Date.now() - stepStartedAt;
    }

    return entry;
  }

  for (const step of flowObj.steps || []) {
    const entry = await runStep(step);
    log.push(entry);

    if (entry.status === 'Error') {
      // onFailureSteps (opcional, en el JSON del flow): contra-asientos u
      // otra compensación a ejecutar SOLO cuando este step específico falla
      // (ej. si no se puede dar de alta el Plazo Fijo, hay que revertir el
      // crédito en Caja de Ahorro y el débito en Cuenta Corriente ya
      // ejecutados en los steps anteriores). Se corren en el orden en que
      // aparecen, pero uno a la vez: si un contra-asiento falla, no tiene
      // sentido seguir con el siguiente (quedaría descalzado), así que se
      // corta ahí — igual que el resto del flow corta en el primer error.
      for (const failureStep of step.onFailureSteps || []) {
        const failureEntry = await runStep(failureStep);
        // Marca esta entry como compensación (no un step "normal" del flow) —
        // el cliente la necesita para no confundirla con el step que hubiera
        // seguido en el camino feliz (mismo índice de array si un step del
        // medio falla, ver runFlowFromCsv en wwwroot/app.js).
        failureEntry.isCompensationStep = true;
        log.push(failureEntry);
        if (failureEntry.status === 'Error') break;
      }
      break;
    }
  }

  return { log, runLogFileName };
}

async function testTokenAcquisition(profileObj) {
  if (String(profileObj.authType || '').trim() !== 'OAuth2ClientCredentials') {
    return {
      ok: false,
      message: `El perfil '${profileObj.name}' no usa OAuth2ClientCredentials (authType actual: '${profileObj.authType}').`,
    };
  }

  // Ignora cualquier token cacheado: esto siempre prueba la obtención real, no un valor viejo.
  tokenCache.delete(profileObj.name);

  const start = Date.now();
  try {
    const token = await getOrRefreshAccessToken(profileObj);
    const durationMs = Date.now() - start;
    const preview = token.length > 10 ? `${token.slice(0, 6)}...${token.slice(-4)}` : token;
    const cached = tokenCache.get(profileObj.name);
    const expiresAtUtc = cached ? new Date(cached.expiresAtMs).toISOString() : null;

    return {
      ok: true,
      message: `Token obtenido correctamente en ${durationMs} ms.`,
      tokenPreview: preview,
      expiresAtUtc,
      durationMs,
    };
  } catch (err) {
    return { ok: false, message: err.message, durationMs: Date.now() - start };
  }
}

module.exports = {
  invokeFlow,
  generateRunId,
  generateRunLogFileName,
  testTokenAcquisition,
  testSybaseConnection,
  appendRunSummary,
  parseRunSummary,
  RUN_LOG_FILE_NAME_PATTERN,
  RUN_ID_PATTERN,
};
