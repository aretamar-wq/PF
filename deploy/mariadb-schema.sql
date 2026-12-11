-- Esquema MariaDB 10 para ApiCore (backend Node.js) — reemplaza el
-- almacenamiento en archivos JSON locales (security.local.json,
-- profiles.local.json, parametria.local.json, logs/processed-operations.json)
-- por estas tablas. Ver "Base de datos (MariaDB)" en README.md.
--
-- Correr una sola vez contra la base configurada en db.local.json
-- (ver db.sample.json), ya creada de antemano:
--   mysql -u root -p apicore < deploy/mariadb-schema.sql
--
-- node/scripts/migrate-json-to-mariadb.js importa, después de esto, los
-- datos que ya hubiera en los archivos JSON.

CREATE TABLE IF NOT EXISTS rol (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  nombre VARCHAR(50) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_rol_nombre (nombre)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Los roles válidos de la app (ver VALID_ROLES en securityStore.js) — fila
-- fija, no se administran desde la UI. 'conciliador' solo usa las conciliaciones.
INSERT INTO rol (nombre) VALUES ('admin'), ('operador'), ('lectura'), ('conciliador')
  ON DUPLICATE KEY UPDATE nombre = VALUES(nombre);

CREATE TABLE IF NOT EXISTS usuarios (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  username VARCHAR(255) NOT NULL,
  display_name VARCHAR(255) NOT NULL DEFAULT '',
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_usuarios_username (username)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Nunca guarda contraseña: la app autentica contra Active Directory (bind
-- LDAP puntual) — esta tabla es un allowlist de qué cuentas de AD pueden
-- entrar y con qué rol, no un almacén de credenciales.

-- usuario_id como PK (no una PK propia + UNIQUE aparte): fuerza como máximo
-- una fila por usuario aunque la tabla esté modelada como relación
-- usuarios<->rol — un usuario, un rol, igual que hoy (ver README, "Modelo
-- de roles").
CREATE TABLE IF NOT EXISTS rol_usuarios (
  usuario_id INT UNSIGNED NOT NULL,
  rol_id INT UNSIGNED NOT NULL,
  PRIMARY KEY (usuario_id),
  KEY idx_rol_usuarios_rol (rol_id),
  CONSTRAINT fk_rol_usuarios_usuario FOREIGN KEY (usuario_id) REFERENCES usuarios (id) ON DELETE CASCADE,
  CONSTRAINT fk_rol_usuarios_rol FOREIGN KEY (rol_id) REFERENCES rol (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Configuración de Active Directory (server/port/useSsl/domain) contra el
-- que se valida el login — antes vivía junto a los usuarios en
-- security.local.json, ahora en su propia tabla singleton (siempre 1 fila,
-- id = 1) para no mezclar configuración con datos de usuarios.
CREATE TABLE IF NOT EXISTS configuracion_ad (
  id TINYINT UNSIGNED NOT NULL,
  server VARCHAR(255) NOT NULL DEFAULT '',
  port INT UNSIGNED NOT NULL DEFAULT 389,
  use_ssl TINYINT(1) NOT NULL DEFAULT 0,
  domain VARCHAR(255) NOT NULL DEFAULT '',
  PRIMARY KEY (id),
  CONSTRAINT chk_configuracion_ad_singleton CHECK (id = 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO configuracion_ad (id, server, port, use_ssl, domain)
  VALUES (1, '', 389, 0, '')
  ON DUPLICATE KEY UPDATE id = id;

-- Parametría: valores fijos por categoría de cuenta + conexión Sybase.
-- Singleton (siempre 1 fila, id = 1) — mismo criterio que configuracion_ad.
CREATE TABLE IF NOT EXISTS parametria (
  id TINYINT UNSIGNED NOT NULL,
  cc_codigo_cuenta VARCHAR(100) NOT NULL DEFAULT '',
  cc_codigo_sistema VARCHAR(100) NOT NULL DEFAULT '',
  cc_transaccion_debito VARCHAR(100) NOT NULL DEFAULT '',
  cc_transaccion_credito VARCHAR(100) NOT NULL DEFAULT '',
  ca_codigo_sistema VARCHAR(100) NOT NULL DEFAULT '',
  ca_transaccion_credito VARCHAR(100) NOT NULL DEFAULT '',
  ca_transaccion_debito VARCHAR(100) NOT NULL DEFAULT '',
  pf_codigo_producto VARCHAR(100) NOT NULL DEFAULT '',
  pf_codigo_movimiento VARCHAR(100) NOT NULL DEFAULT '',
  sybase_connection_string VARCHAR(1000) NOT NULL DEFAULT '',
  sybase_usuario VARCHAR(255) NOT NULL DEFAULT '',
  -- Cifrada (AES-256-GCM, ver node/lib/cryptoUtil.js) — más ancha que un
  -- VARCHAR(255) de contraseña en texto plano porque el formato guardado es
  -- "iv:authTag:ciphertext" en hexadecimal (~56 bytes de overhead antes de
  -- contar la contraseña en sí).
  sybase_password VARCHAR(500) NOT NULL DEFAULT '',
  -- URL base de QNet (billetera) hasta ".../rest/Nova" — el step "Consultar
  -- CBU destino" de "Transferencia DEBIN - File" le agrega
  -- "/ConsultaCBU/{{creditoCbu}}" (ver Flows/transferencia-debin-files.json).
  consulta_cbu_base_url VARCHAR(500) NOT NULL DEFAULT '',
  -- Tope diario (monto acumulado) que puede transferir un mismo CUIT origen
  -- (debitoCuit) en "Transferencia DEBIN - File" — 4 límites totalmente
  -- independientes entre sí: moneda (ARS/USD) × destinatario (mismo CUIT o
  -- terceros, ver mismoTitular en Flows/transferencia-debin-files.json). Lo
  -- transferido a terceros no afecta el tope de mismo CUIT, ni ARS afecta a
  -- USD (ver getTransferidoHoyPorCuit/transferidoHoyKey en
  -- node/lib/debinOutputStore.js). Vacío = sin límite para esa combinación
  -- (no bloquea nada). Se guarda como texto libre (igual que los "importe"
  -- de dbn_out/dbn_consulta) y se castea a número recién al compararlo.
  debin_limite_diario_ars_mismo_cuit VARCHAR(50) NOT NULL DEFAULT '',
  debin_limite_diario_ars_terceros VARCHAR(50) NOT NULL DEFAULT '',
  debin_limite_diario_usd_mismo_cuit VARCHAR(50) NOT NULL DEFAULT '',
  debin_limite_diario_usd_terceros VARCHAR(50) NOT NULL DEFAULT '',
  -- Feriados bancarios (yyyy-MM-dd o dd/MM/yyyy, separados por salto de línea o coma): IBS pasa
  -- los movimientos de fines de semana y feriados al próximo día hábil (conciliación de transferencias).
  calendario_feriados VARCHAR(4000) NOT NULL DEFAULT '',
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  CONSTRAINT chk_parametria_singleton CHECK (id = 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Si la tabla ya existía de una instalación anterior a estos campos (correr
-- este archivo es idempotente: CREATE TABLE IF NOT EXISTS no la toca si ya
-- existe), esto la pone al día sin perder los datos que ya tenía.
ALTER TABLE parametria ADD COLUMN IF NOT EXISTS consulta_cbu_base_url VARCHAR(500) NOT NULL DEFAULT '';
ALTER TABLE parametria ADD COLUMN IF NOT EXISTS debin_limite_diario_ars_mismo_cuit VARCHAR(50) NOT NULL DEFAULT '';
ALTER TABLE parametria ADD COLUMN IF NOT EXISTS debin_limite_diario_ars_terceros VARCHAR(50) NOT NULL DEFAULT '';
ALTER TABLE parametria ADD COLUMN IF NOT EXISTS debin_limite_diario_usd_mismo_cuit VARCHAR(50) NOT NULL DEFAULT '';
ALTER TABLE parametria ADD COLUMN IF NOT EXISTS debin_limite_diario_usd_terceros VARCHAR(50) NOT NULL DEFAULT '';
ALTER TABLE parametria ADD COLUMN IF NOT EXISTS calendario_feriados VARCHAR(4000) NOT NULL DEFAULT '';

-- Migración: cc_transaccion / ca_transaccion pasan a ser cc_transaccion_debito
-- / ca_transaccion_credito (mismo valor que ya tenían cargado, solo cambia el
-- nombre de la columna) y se agregan cc_transaccion_credito /
-- ca_transaccion_debito para completar la matriz débito/crédito de cada
-- cuenta. CHANGE COLUMN IF EXISTS (en vez de RENAME COLUMN a secas) es
-- idempotente como el resto de este archivo: en una instalación nueva
-- cc_transaccion/ca_transaccion nunca existieron (CREATE TABLE de arriba ya
-- crea la tabla con los nombres nuevos) y estas dos líneas no hacen nada; en
-- una instalación existente renombran la columna la primera vez, y no
-- rompen si el archivo se vuelve a correr después.
ALTER TABLE parametria CHANGE COLUMN IF EXISTS cc_transaccion cc_transaccion_debito VARCHAR(100) NOT NULL DEFAULT '';
ALTER TABLE parametria CHANGE COLUMN IF EXISTS ca_transaccion ca_transaccion_credito VARCHAR(100) NOT NULL DEFAULT '';
ALTER TABLE parametria ADD COLUMN IF NOT EXISTS cc_transaccion_credito VARCHAR(100) NOT NULL DEFAULT '' AFTER cc_transaccion_debito;
ALTER TABLE parametria ADD COLUMN IF NOT EXISTS ca_transaccion_debito VARCHAR(100) NOT NULL DEFAULT '' AFTER ca_transaccion_credito;

INSERT INTO parametria (
    id, cc_codigo_cuenta, cc_codigo_sistema, cc_transaccion_debito, cc_transaccion_credito,
    ca_codigo_sistema, ca_transaccion_credito, ca_transaccion_debito,
    pf_codigo_producto, pf_codigo_movimiento,
    sybase_connection_string, sybase_usuario, sybase_password
  ) VALUES (
    1, '', '', '', '',
    '', '', '',
    '', '',
    'Driver={Adaptive Server Enterprise};NetworkAddress=Aconquija4.bv.voii.com.ar,5000;Database=Banksys;Uid={{usuario}};Pwd={{password}}', '', ''
  )
  ON DUPLICATE KEY UPDATE id = id;

-- Perfiles de conexión (baseUrl/novaBaseUrl, auth, certificado cliente) —
-- mismos campos que profiles.local.json, "name" es la clave única que ya
-- usaba el archivo.
CREATE TABLE IF NOT EXISTS perfiles (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  name VARCHAR(255) NOT NULL,
  base_url VARCHAR(500) NOT NULL DEFAULT '',
  nova_base_url VARCHAR(500) NOT NULL DEFAULT '',
  auth_type VARCHAR(50) NOT NULL DEFAULT '',
  api_key_or_token VARCHAR(1000) NOT NULL DEFAULT '',
  api_key_header_name VARCHAR(255) NOT NULL DEFAULT '',
  token_url VARCHAR(500) NOT NULL DEFAULT '',
  -- client_id/client_secret/client_cert_passphrase cifrados (AES-256-GCM,
  -- ver node/lib/cryptoUtil.js) — más anchos que el dato en texto plano
  -- porque el formato guardado es "iv:authTag:ciphertext" en hexadecimal
  -- (~56 bytes de overhead antes de contar el valor real). apiKeyOrToken
  -- queda sin cifrar por ahora.
  client_id VARCHAR(500) NOT NULL DEFAULT '',
  client_secret VARCHAR(500) NOT NULL DEFAULT '',
  client_cert_pfx_path VARCHAR(500) NOT NULL DEFAULT '',
  client_cert_passphrase VARCHAR(500) NOT NULL DEFAULT '',
  -- Campos OAuth2 avanzados que la UI no expone (tokenParams, tokenHeaders,
  -- tokenAccessTokenPath, tokenAuthHeaderFormat, tokenAuthHeaderName,
  -- tokenBodyContentType, tokenExpiresInPath, tokenMethod — ver
  -- "Limitaciones conocidas" en README) — un solo JSON en vez de 8 columnas
  -- sparse casi siempre NULL; profileStore.js los aplana de vuelta al nivel
  -- superior del objeto perfil al leer, para que flowEngine.js no note la
  -- diferencia.
  token_extra_json JSON NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_perfiles_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Perfil predeterminado: con el que ejecutan los flows los roles que no son admin
-- (solo el admin ve y elige perfiles). Uno solo marcado; lo marca el admin.
ALTER TABLE perfiles ADD COLUMN IF NOT EXISTS predeterminado TINYINT(1) NOT NULL DEFAULT 0;

-- Registro de operaciones (cuit + numeroComprobante) ya ejecutadas, para
-- bloquear un reintento antes de llamar a ningún endpoint del banco. La
-- UNIQUE KEY (cuit, numero_comprobante) hace de índice de deduplicación
-- (mismo criterio que la Map en findDuplicateOperations) y de defensa
-- contra un INSERT duplicado por una carrera entre dos corridas.
CREATE TABLE IF NOT EXISTS operaciones_procesadas (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  cuit VARCHAR(50) NOT NULL,
  numero_comprobante VARCHAR(100) NOT NULL,
  id_mensaje VARCHAR(100) NOT NULL DEFAULT '',
  -- Los siguientes 5 campos son específicos de "Alta de Plazo Fijos - File"
  -- (quedan vacíos/en 0 para cualquier otro flow que registre acá en el
  -- futuro) — código de cuenta de Caja de Ahorro usado para fondear el
  -- plazo fijo, importe neto y fecha de vencimiento tal como los devolvió
  -- el alta (mismos valores que pfDetailRows/pfout-...csv), el valor de
  -- Circuito de esa fila (0 = flujo completo, 1 = solo alta) y un flag
  -- binario de si el plazo fijo se pagó — arranca siempre en 0 al
  -- registrar la operación (confirmar el alta no es lo mismo que
  -- confirmar el pago); algún proceso posterior lo pasa a 1.
  caja_ahorro VARCHAR(100) NOT NULL DEFAULT '',
  importe_neto VARCHAR(50) NOT NULL DEFAULT '',
  fecha_vencimiento VARCHAR(50) NOT NULL DEFAULT '',
  tipo_circuito VARCHAR(10) NOT NULL DEFAULT '',
  pf_pagado TINYINT(1) NOT NULL DEFAULT 0,
  -- Apellido y Nombre del titular, tal como vino en el CSV de "Alta de
  -- Plazo Fijos - File" — no se usaba hasta ahora (pfDetailRows/pfout-...csv
  -- ya lo tenía, pero no se guardaba acá). Lo necesita el flow "Pago de
  -- Plazo Fijos" para el Renglon2 del crédito en Cuenta Corriente.
  apellido_nombre VARCHAR(255) NOT NULL DEFAULT '',
  -- Monto y Plazo (días) tal como vinieron en el CSV de entrada (columnas
  -- "Monto"/"Plazo", inputs importe/plazo del flow) — a diferencia de
  -- importe_neto/fecha_vencimiento, que son lo que el banco DEVOLVIÓ al
  -- dar de alta el plazo fijo, estos 2 son lo que se PIDIÓ en el archivo.
  monto VARCHAR(50) NOT NULL DEFAULT '',
  plazo VARCHAR(10) NOT NULL DEFAULT '',
  -- "operacion" y "tna" del archivo de SALIDA (pfout-...csv/pfDetailRows) —
  -- número de operación del plazo fijo y tasa nominal anual, tal como los
  -- devolvió el banco al dar de alta (mismo "first" del output del banco
  -- que ya completa importe_neto/fecha_vencimiento).
  operacion VARCHAR(50) NOT NULL DEFAULT '',
  tna VARCHAR(50) NOT NULL DEFAULT '',
  processed_at DATETIME NOT NULL,
  processed_by VARCHAR(255) NOT NULL DEFAULT '',
  PRIMARY KEY (id),
  UNIQUE KEY uk_operaciones_cuit_comprobante (cuit, numero_comprobante)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Si la tabla ya existía de una instalación anterior a estos 5 campos
-- (correr este archivo es idempotente: CREATE TABLE IF NOT EXISTS no la
-- toca si ya existe), esto la pone al día sin perder los datos que ya tenía.
ALTER TABLE operaciones_procesadas ADD COLUMN IF NOT EXISTS caja_ahorro VARCHAR(100) NOT NULL DEFAULT '';
ALTER TABLE operaciones_procesadas ADD COLUMN IF NOT EXISTS importe_neto VARCHAR(50) NOT NULL DEFAULT '';
ALTER TABLE operaciones_procesadas ADD COLUMN IF NOT EXISTS fecha_vencimiento VARCHAR(50) NOT NULL DEFAULT '';
ALTER TABLE operaciones_procesadas ADD COLUMN IF NOT EXISTS tipo_circuito VARCHAR(10) NOT NULL DEFAULT '';
ALTER TABLE operaciones_procesadas ADD COLUMN IF NOT EXISTS pf_pagado TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE operaciones_procesadas ADD COLUMN IF NOT EXISTS apellido_nombre VARCHAR(255) NOT NULL DEFAULT '';
ALTER TABLE operaciones_procesadas ADD COLUMN IF NOT EXISTS monto VARCHAR(50) NOT NULL DEFAULT '';
ALTER TABLE operaciones_procesadas ADD COLUMN IF NOT EXISTS plazo VARCHAR(10) NOT NULL DEFAULT '';
ALTER TABLE operaciones_procesadas ADD COLUMN IF NOT EXISTS operacion VARCHAR(50) NOT NULL DEFAULT '';
ALTER TABLE operaciones_procesadas ADD COLUMN IF NOT EXISTS tna VARCHAR(50) NOT NULL DEFAULT '';
-- Detalle del alta (TEM, capital, interés y otros conceptos) tal como lo devolvió el
-- banco: para informar el resultado original cuando una fila se repite.
ALTER TABLE operaciones_procesadas ADD COLUMN IF NOT EXISTS tem VARCHAR(50) NOT NULL DEFAULT '';
ALTER TABLE operaciones_procesadas ADD COLUMN IF NOT EXISTS monto_capital VARCHAR(50) NOT NULL DEFAULT '';
ALTER TABLE operaciones_procesadas ADD COLUMN IF NOT EXISTS monto_interes VARCHAR(50) NOT NULL DEFAULT '';
ALTER TABLE operaciones_procesadas ADD COLUMN IF NOT EXISTS otros VARCHAR(500) NOT NULL DEFAULT '';
-- Cuándo, quién y con qué IdMensaje se pagó el plazo fijo ("Pago de Plazo
-- Fijos", ver markOperationsPaid) — para la conciliación diaria de pagos.
-- NULL/vacío en los pagados antes de existir estas columnas.
ALTER TABLE operaciones_procesadas ADD COLUMN IF NOT EXISTS pf_pagado_en DATETIME NULL;
ALTER TABLE operaciones_procesadas ADD COLUMN IF NOT EXISTS pf_pagado_por VARCHAR(255) NOT NULL DEFAULT '';
ALTER TABLE operaciones_procesadas ADD COLUMN IF NOT EXISTS pf_pago_id_mensaje VARCHAR(100) NOT NULL DEFAULT '';

-- Índice para el flow "Pago de Plazo Fijos" (findOperationsToPay en
-- processedOperationsStore.js): busca por fecha_vencimiento + tipo_circuito
-- + pf_pagado todos los días, sin este índice sería un full scan de la
-- tabla cada vez que se aprieta "Buscar plazos fijos a pagar".
CREATE INDEX IF NOT EXISTS idx_operaciones_vencimiento_pago
  ON operaciones_procesadas (fecha_vencimiento, tipo_circuito, pf_pagado);

-- Registro en base del contenido de dbnout-...csv (detalle de cada
-- Transferencia DEBIN de un archivo procesado) y dbnconsulta-...csv
-- (resultado de consultar el estado de cada una) — además del .csv que ya
-- se guarda en files/ (ver "Archivos de salida (files/)" en el README),
-- estas tablas quedan como registro consultable de quién ejecutó la carga
-- y cuándo. Una fila de la tabla por cada fila del .csv correspondiente;
-- nunca se leen para deduplicar (eso lo sigue haciendo
-- operaciones_procesadas), son puramente de registro/auditoría.
CREATE TABLE IF NOT EXISTS dbn_out (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  credito_cuit VARCHAR(50) NOT NULL DEFAULT '',
  credito_cbu VARCHAR(50) NOT NULL DEFAULT '',
  credito_titular VARCHAR(255) NOT NULL DEFAULT '',
  debito_cuit VARCHAR(50) NOT NULL DEFAULT '',
  debito_cbu VARCHAR(50) NOT NULL DEFAULT '',
  debito_titular VARCHAR(255) NOT NULL DEFAULT '',
  id_comprobante VARCHAR(100) NOT NULL DEFAULT '',
  moneda VARCHAR(20) NOT NULL DEFAULT '',
  importe VARCHAR(50) NOT NULL DEFAULT '',
  codigo_respuesta VARCHAR(100) NOT NULL DEFAULT '',
  descripcion_respuesta VARCHAR(500) NOT NULL DEFAULT '',
  id_respuesta VARCHAR(100) NOT NULL DEFAULT '',
  id_mensaje VARCHAR(100) NOT NULL DEFAULT '',
  realizado VARCHAR(1) NOT NULL DEFAULT '',
  ejecutado_por VARCHAR(255) NOT NULL DEFAULT '',
  ejecutado_en DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY idx_dbn_out_id_mensaje (id_mensaje)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- id_mensaje/id_comprobante/id_operacion quedan como columnas propias (se
-- usan para buscar); el resto de las ~58 columnas que trae la respuesta de
-- "Consulta DEBIN (solo)" (ver DEBIN_CONSULTA_COLUMNS en wwwroot/app.js) se
-- guardan enteras en respuesta_json — mismo criterio que token_extra_json
-- en "perfiles", para no tener que mantener sincronizada una columna por
-- campo si Nova-Link agrega uno nuevo.
CREATE TABLE IF NOT EXISTS dbn_consulta (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  id_mensaje VARCHAR(100) NOT NULL DEFAULT '',
  id_comprobante VARCHAR(100) NOT NULL DEFAULT '',
  id_operacion VARCHAR(100) NOT NULL DEFAULT '',
  -- Datos del archivo de ENTRADA de "Transferencia DEBIN - File" (CUIT
  -- destino, CBU destino, Nombre destino, CUIT origen, CBU origen, Nombre
  -- origen, Moneda, Monto — mismos nombres y tipos que ya usa dbn_out para
  -- estos mismos 8 campos). Nro_Comprobante no se duplica: ya es
  -- id_comprobante, de arriba.
  credito_cuit VARCHAR(50) NOT NULL DEFAULT '',
  credito_cbu VARCHAR(50) NOT NULL DEFAULT '',
  credito_titular VARCHAR(255) NOT NULL DEFAULT '',
  debito_cuit VARCHAR(50) NOT NULL DEFAULT '',
  debito_cbu VARCHAR(50) NOT NULL DEFAULT '',
  debito_titular VARCHAR(255) NOT NULL DEFAULT '',
  moneda VARCHAR(20) NOT NULL DEFAULT '',
  importe VARCHAR(50) NOT NULL DEFAULT '',
  -- Resultado de la transferencia ORIGINAL (el POST credin, antes de
  -- cualquier consulta de estado) — mismas columnas que tenía dbn_out para
  -- esto (dbn_out dejó de recibir filas nuevas: ver "Archivos de salida
  -- (files/)" en el README, ya no se genera dbnout-...csv). codigo_respuesta/
  -- descripcion_respuesta son los de ESA llamada, no los de la consulta de
  -- estado posterior (esos quedan en respuesta_json, ver más abajo).
  -- realizado = 's'/'n' según si la transferencia se llegó a hacer.
  codigo_respuesta VARCHAR(100) NOT NULL DEFAULT '',
  descripcion_respuesta VARCHAR(500) NOT NULL DEFAULT '',
  realizado VARCHAR(1) NOT NULL DEFAULT '',
  error_consulta VARCHAR(500) NOT NULL DEFAULT '',
  respuesta_json JSON NULL,
  ejecutado_por VARCHAR(255) NOT NULL DEFAULT '',
  ejecutado_en DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY idx_dbn_consulta_id_mensaje (id_mensaje)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Si la tabla ya existía de una instalación anterior a estos campos (correr
-- este archivo es idempotente: CREATE TABLE IF NOT EXISTS no la toca si ya
-- existe), esto la pone al día sin perder los datos que ya tenía.
ALTER TABLE dbn_consulta ADD COLUMN IF NOT EXISTS credito_cuit VARCHAR(50) NOT NULL DEFAULT '';
ALTER TABLE dbn_consulta ADD COLUMN IF NOT EXISTS credito_cbu VARCHAR(50) NOT NULL DEFAULT '';
ALTER TABLE dbn_consulta ADD COLUMN IF NOT EXISTS credito_titular VARCHAR(255) NOT NULL DEFAULT '';
ALTER TABLE dbn_consulta ADD COLUMN IF NOT EXISTS debito_cuit VARCHAR(50) NOT NULL DEFAULT '';
ALTER TABLE dbn_consulta ADD COLUMN IF NOT EXISTS debito_cbu VARCHAR(50) NOT NULL DEFAULT '';
ALTER TABLE dbn_consulta ADD COLUMN IF NOT EXISTS debito_titular VARCHAR(255) NOT NULL DEFAULT '';
ALTER TABLE dbn_consulta ADD COLUMN IF NOT EXISTS moneda VARCHAR(20) NOT NULL DEFAULT '';
ALTER TABLE dbn_consulta ADD COLUMN IF NOT EXISTS importe VARCHAR(50) NOT NULL DEFAULT '';
ALTER TABLE dbn_consulta ADD COLUMN IF NOT EXISTS codigo_respuesta VARCHAR(100) NOT NULL DEFAULT '';
ALTER TABLE dbn_consulta ADD COLUMN IF NOT EXISTS descripcion_respuesta VARCHAR(500) NOT NULL DEFAULT '';
ALTER TABLE dbn_consulta ADD COLUMN IF NOT EXISTS realizado VARCHAR(1) NOT NULL DEFAULT '';

-- Para la conciliación de transferencias con IBS: búsqueda por rango de
-- fechas de ejecución y por comprobante, sin recorrer toda la tabla.
CREATE INDEX IF NOT EXISTS idx_dbn_consulta_ejecutado_en ON dbn_consulta (ejecutado_en);
CREATE INDEX IF NOT EXISTS idx_dbn_consulta_comprobante ON dbn_consulta (id_comprobante);

-- BankService (transferencias QNET), para la "Conciliación Transferencias CA -> CC"
-- y la Conciliación Loop. Se carga desde el CSV (Movimientos_BankService-mmaaaa.csv
-- o de cualquier rango) y la conciliación lo lee siempre de acá. Minimización de
-- datos: solo lo que usa la conciliación (con el CUIT del titular), sin nombres ni CBU.
CREATE TABLE IF NOT EXISTS bankservice_cargas (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  nombre VARCHAR(255) NOT NULL,
  hash CHAR(64) NOT NULL,
  filas_leidas INT NOT NULL DEFAULT 0,
  insertadas INT NOT NULL DEFAULT 0,
  actualizadas INT NOT NULL DEFAULT 0,
  sin_cambios INT NOT NULL DEFAULT 0,
  rechazadas INT NOT NULL DEFAULT 0,
  conflictos INT NOT NULL DEFAULT 0,
  fecha_min DATE NULL,
  fecha_max DATE NULL,
  rechazos_json LONGTEXT NULL,
  cargado_por VARCHAR(255) NOT NULL DEFAULT '',
  cargado_en DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_bankservice_cargas_hash (hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS bankservice_movimientos (
  comprobante VARCHAR(30) NOT NULL,
  moncod VARCHAR(2) NOT NULL,
  cuecod VARCHAR(20) NOT NULL,
  cuit_titular VARCHAR(20) NOT NULL DEFAULT '',
  monto DECIMAL(18,2) NOT NULL,
  estado VARCHAR(20) NOT NULL,
  creada DATETIME NOT NULL,
  ejecutada DATETIME NULL,
  fecha_operacion DATE NOT NULL,
  error VARCHAR(500) NOT NULL DEFAULT '',
  carga_id BIGINT UNSIGNED NOT NULL,
  cargado_en DATETIME NOT NULL,
  PRIMARY KEY (comprobante),
  KEY idx_bankservice_mov_fecha (fecha_operacion),
  KEY idx_bankservice_mov_ejecutada (ejecutada),
  CONSTRAINT fk_bankservice_mov_carga FOREIGN KEY (carga_id) REFERENCES bankservice_cargas (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Si la tabla ya existía: el CUIT del titular (se completa al volver a cargar los CSV).
ALTER TABLE bankservice_movimientos ADD COLUMN IF NOT EXISTS cuit_titular VARCHAR(20) NOT NULL DEFAULT '' AFTER cuecod;
-- Titular y destinatario de la operación (nombre y CUIT): para las excepciones y el
-- archivo de ajuste. Las operaciones ya cargadas se completan al volver a subir sus CSV.
ALTER TABLE bankservice_movimientos ADD COLUMN IF NOT EXISTS titular VARCHAR(255) NOT NULL DEFAULT '' AFTER error;
ALTER TABLE bankservice_movimientos ADD COLUMN IF NOT EXISTS destinatario VARCHAR(255) NOT NULL DEFAULT '' AFTER titular;
ALTER TABLE bankservice_movimientos ADD COLUMN IF NOT EXISTS cuit_destinatario VARCHAR(20) NOT NULL DEFAULT '' AFTER destinatario;
-- Sentido de la transferencia: CA_CC (de la Caja de Ahorro del cliente a una Cuenta
-- Corriente, lo habitual) o CC_CA (de una Cuenta Corriente a la Caja de Ahorro del
-- cliente, cuecod_destino). cuecod es siempre la cuenta del CBU origen.
ALTER TABLE bankservice_movimientos ADD COLUMN IF NOT EXISTS sentido VARCHAR(5) NOT NULL DEFAULT 'CA_CC' AFTER cuit_destinatario;
ALTER TABLE bankservice_movimientos ADD COLUMN IF NOT EXISTS cuecod_destino VARCHAR(20) NOT NULL DEFAULT '' AFTER sentido;

-- Cada cambio de estado (incluido el alta) de una operación de BankService.
CREATE TABLE IF NOT EXISTS bankservice_auditoria (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  comprobante VARCHAR(30) NOT NULL,
  estado_anterior VARCHAR(20) NULL,
  estado_nuevo VARCHAR(20) NOT NULL,
  carga_id BIGINT UNSIGNED NOT NULL,
  fecha DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY idx_bankservice_aud_comprobante (comprobante),
  CONSTRAINT fk_bankservice_aud_carga FOREIGN KEY (carga_id) REFERENCES bankservice_cargas (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Foto diaria de los débitos pendientes de IBS (la consulta devuelve solo el estado
-- del momento): una por día, la última del día pisa a la anterior.
CREATE TABLE IF NOT EXISTS ibs_pendientes_fotos (
  fecha DATE NOT NULL,
  tomada_en DATETIME NOT NULL,
  filas INT NOT NULL DEFAULT 0,
  contenido LONGTEXT NOT NULL,
  PRIMARY KEY (fecha)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Historia de la "Conciliación Transferencias CA -> CC": el resultado de cada día
-- conciliado (fecha de la operación en BankService). Cada conciliación pisa los días
-- de su período con lo último; el gráfico de historia lee de acá sin volver a IBS.
CREATE TABLE IF NOT EXISTS transf_ca_cc_dias (
  fecha DATE NOT NULL,
  aprobadas INT NOT NULL DEFAULT 0,
  ejecutadas INT NOT NULL DEFAULT 0,
  pendientes INT NOT NULL DEFAULT 0,
  sin_registro INT NOT NULL DEFAULT 0,
  por_contabilizar INT NOT NULL DEFAULT 0,
  pend_ars INT NOT NULL DEFAULT 0,
  pend_usd INT NOT NULL DEFAULT 0,
  importe_pend_ars DECIMAL(18,2) NOT NULL DEFAULT 0,
  importe_pend_usd DECIMAL(18,2) NOT NULL DEFAULT 0,
  excepciones INT NOT NULL DEFAULT 0,
  semaforo_ibs VARCHAR(10) NOT NULL DEFAULT '',
  semaforo_bs VARCHAR(10) NOT NULL DEFAULT '',
  excepciones_json LONGTEXT NULL,
  generado_en DATETIME NOT NULL,
  generado_por VARCHAR(255) NOT NULL DEFAULT '',
  PRIMARY KEY (fecha)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- --- Conciliación FX -----------------------------------------------------------
-- Órdenes de compra / venta de dólares de BankService (fx-orders-settlement-*.csv).
-- Se guardan el CUIT y el nombre del cliente.
CREATE TABLE IF NOT EXISTS fx_cargas (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  nombre VARCHAR(255) NOT NULL,
  hash CHAR(64) NOT NULL,
  filas_leidas INT NOT NULL DEFAULT 0,
  insertadas INT NOT NULL DEFAULT 0,
  actualizadas INT NOT NULL DEFAULT 0,
  sin_cambios INT NOT NULL DEFAULT 0,
  rechazadas INT NOT NULL DEFAULT 0,
  conflictos INT NOT NULL DEFAULT 0,
  fecha_min DATE NULL,
  fecha_max DATE NULL,
  rechazos_json LONGTEXT NULL,
  cargado_por VARCHAR(255) NOT NULL DEFAULT '',
  cargado_en DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_fx_cargas_hash (hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS fx_ordenes (
  id VARCHAR(64) NOT NULL,
  comprobante VARCHAR(30) NOT NULL DEFAULT '',
  ticket VARCHAR(30) NOT NULL DEFAULT '',
  status VARCHAR(40) NOT NULL,
  side VARCHAR(4) NOT NULL,
  ars DECIMAL(18,2) NOT NULL,
  usd DECIMAL(18,2) NOT NULL,
  precio VARCHAR(30) NULL,
  creada DATETIME NOT NULL,
  confirmada DATETIME NULL,
  fecha_operacion DATE NOT NULL,
  customer_cuit VARCHAR(20) NOT NULL DEFAULT '',
  fail_reason VARCHAR(500) NOT NULL DEFAULT '',
  failure_category VARCHAR(50) NOT NULL DEFAULT '',
  funded_by VARCHAR(20) NOT NULL DEFAULT '',
  carga_id BIGINT UNSIGNED NOT NULL,
  cargado_en DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_fx_ordenes_comprobante (comprobante),
  KEY ix_fx_ordenes_fecha (fecha_operacion)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS fx_auditoria (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  orden_id VARCHAR(64) NOT NULL,
  estado_anterior VARCHAR(40) NULL,
  estado_nuevo VARCHAR(40) NOT NULL,
  carga_id BIGINT UNSIGNED NOT NULL,
  fecha DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_fx_auditoria_orden (orden_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Nombre del cliente (customerFullName), para mostrarlo en las excepciones.
ALTER TABLE fx_ordenes ADD COLUMN IF NOT EXISTS customer_nombre VARCHAR(255) NOT NULL DEFAULT '' AFTER customer_cuit;
-- Quién fondea la orden (fundedBy de BankService): TENANT se concilia contra los
-- movimientos 25001-25012 y BANK contra 25034/25035.
ALTER TABLE fx_ordenes ADD COLUMN IF NOT EXISTS funded_by VARCHAR(20) NOT NULL DEFAULT '' AFTER customer_nombre;

-- Ajustes de conciliación ejecutados (flow "Ajuste de conciliación FX - File"): un
-- débito o crédito por comprobante + movimiento + moneda, para no repetirlo si el
-- mismo archivo de excepciones se vuelve a subir.
CREATE TABLE IF NOT EXISTS ajustes_conciliacion (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  comprobante VARCHAR(30) NOT NULL,
  movcod VARCHAR(10) NOT NULL,
  moneda VARCHAR(3) NOT NULL,
  cuenta VARCHAR(30) NOT NULL,
  importe DECIMAL(18,2) NOT NULL,
  fecha_operacion DATE NOT NULL,
  sistcod VARCHAR(5) NOT NULL DEFAULT '',
  trancod VARCHAR(10) NOT NULL DEFAULT '',
  tipo_excepcion VARCHAR(120) NOT NULL DEFAULT '',
  titular VARCHAR(255) NOT NULL DEFAULT '',
  cuit VARCHAR(20) NOT NULL DEFAULT '',
  id_mensaje VARCHAR(40) NOT NULL DEFAULT '',
  ejecutado_por VARCHAR(255) NOT NULL DEFAULT '',
  ejecutado_en DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_ajustes_conciliacion (comprobante, movcod, moneda)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
-- Contraparte del movimiento (Descripcion_Contraparte / CUIT_Contraparte del archivo de
-- excepciones de FX): va en los renglones del ajuste.
ALTER TABLE ajustes_conciliacion ADD COLUMN IF NOT EXISTS contraparte_descripcion VARCHAR(255) NOT NULL DEFAULT '' AFTER cuit;
ALTER TABLE ajustes_conciliacion ADD COLUMN IF NOT EXISTS contraparte_cuit VARCHAR(20) NOT NULL DEFAULT '' AFTER contraparte_descripcion;

-- Resultado de cada día conciliado (uno por día y lado: BUY / SELL); se pisa al reconciliar.
CREATE TABLE IF NOT EXISTS fx_dias (
  fecha DATE NOT NULL,
  lado VARCHAR(4) NOT NULL,
  completadas INT NOT NULL DEFAULT 0,
  completas INT NOT NULL DEFAULT 0,
  pendientes INT NOT NULL DEFAULT 0,
  diferencias INT NOT NULL DEFAULT 0,
  importe_ars DECIMAL(18,2) NOT NULL DEFAULT 0,
  importe_usd DECIMAL(18,2) NOT NULL DEFAULT 0,
  pend_ars DECIMAL(18,2) NOT NULL DEFAULT 0,
  pend_usd DECIMAL(18,2) NOT NULL DEFAULT 0,
  excepciones INT NOT NULL DEFAULT 0,
  semaforo VARCHAR(10) NOT NULL DEFAULT '',
  generado_en DATETIME NOT NULL,
  generado_por VARCHAR(255) NOT NULL DEFAULT '',
  PRIMARY KEY (fecha, lado)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- --- Informe de movimientos pendientes ------------------------------------------
-- Códigos de movimiento (movcod) de los débitos pendientes de IBS que muestra el
-- informe, con una descripción. Se administran desde Parametría (solo admin).
CREATE TABLE IF NOT EXISTS informe_pendientes_movimientos (
  movcod VARCHAR(10) NOT NULL,
  descripcion VARCHAR(255) NOT NULL DEFAULT '',
  actualizado_por VARCHAR(255) NOT NULL DEFAULT '',
  actualizado_en DATETIME NULL,
  PRIMARY KEY (movcod)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO informe_pendientes_movimientos (movcod, descripcion) VALUES
  ('25030', 'Transferencias CA -> CC (débito)'),
  ('25031', 'Transferencias CA -> CC (crédito)'),
  ('25032', 'Pago de Servicios (débito)'),
  ('25033', 'Pago de Servicios (crédito)');
