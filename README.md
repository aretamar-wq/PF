# ApiCore

Aplicación web local, **portable** (no hace falta compilar ni instalar ningún
runtime — el que trae Windows alcanza), que ejecuta *flows* — secuencias de
llamadas a las APIs REST de un core bancario — definidos en archivos JSON
editables sin reiniciar nada.

El servidor es un script de **PowerShell** (el que ya viene instalado en
cualquier Windows 10/11), que expone una API local y sirve una página web
sencilla (HTML/CSS/JS, sin frameworks ni dependencias) para manejarla desde el
navegador. No hay que compilar nada ni instalar .NET, Node, Python ni ningún
runtime adicional — sí hace falta una base **MariaDB** accesible por red (en
el mismo servidor o en otro), donde vive todo lo que antes eran archivos
`*.local.json` — ver "Base de datos (MariaDB)" más abajo.

> **Importante:** hoy la app tiene 3 flows operativos —
> `Flows/plazo-fijo-cocos-files-sql.json` ("Alta de Plazo Fijos - File"),
> `Flows/transferencia-debin-files.json` ("Transferencia DEBIN - File", por
> archivo `.csv`) y `Flows/debin-consultar.json` ("Consulta DEBIN",
> manual) —, más cuatro dependencias/flows ocultos que no aparecen en la
> lista (`Flows/recupera-cuentas-sql.json`,
> `Flows/plazo-fijo-cocos-files-solo-alta.json`,
> `Flows/transferencia-debin-consultar.json` y
> `Flows/transferencia-debin.json` — "Transferencia DEBIN" manual, oculto a
> propósito, ver "Módulo de flows ocultos"). Los demás flows de versiones
> anteriores (ejemplos con
> endpoints ficticios, variantes manuales/CSV previas de Plazo Fijo Cocos,
> consultas sueltas) se borraron del repo — el historial de git los tiene
> si hace falta recuperar alguno como referencia.

## Cómo correrla

1. Descargá o cloná el repo — es solo texto y un puñado de librerías .NET
   vendorizadas (ver "Base de datos (MariaDB)"), no hay nada para compilar.
2. Tené a mano una base **MariaDB 10** (en el mismo equipo o en otro
   alcanzable por red), aplicá el schema y completá `db.local.json` con los
   datos de conexión — ver "Base de datos (MariaDB)" más abajo para el paso a
   paso completo (el primer login exitoso contra Active Directory se da de
   alta solo como administrador, no hace falta crear usuarios a mano).
3. Hacé doble click en **`Iniciar.bat`**. Esto abre PowerShell, levanta el
   servidor local y abre tu navegador en `http://localhost:8787/`
   automáticamente.
   - Si preferís lanzarlo a mano: `powershell -ExecutionPolicy Bypass -File server.ps1`
     (el `-ExecutionPolicy Bypass` es solo para esa ejecución, no cambia
     ninguna configuración del sistema).
   - Si el puerto 8787 está ocupado: `powershell -ExecutionPolicy Bypass -File server.ps1 -Port 8899`
4. Para cerrarla, cerrá la ventana de PowerShell (o Ctrl+C).

## Instalación en Linux (nginx + systemd)

Ninguno de los dos backends usa PHP para nada. En un servidor Linux con
nginx + PHP ya instalados (por ejemplo, sirviendo otros sitios), esto se
agrega aparte sin tocar el PHP existente: nginx solo hace de reverse proxy
hacia el backend elegido, igual que podría hacerlo hacia un backend PHP-FPM
en otro `server {}`.

Hay **dos backends intercambiables**, que sirven exactamente la misma
`wwwroot/`, los mismos `Flows/*.json` y la misma base MariaDB (ver "Base de
datos (MariaDB)" más abajo) — el frontend no sabe ni le importa cuál de los
dos tiene enfrente. Elegí uno, **no hace falta correr los dos a la vez** en
el mismo servidor:

- **PowerShell** (`server.ps1`, el mismo motor que Windows) — conviene si ya
  vas a instalar `pwsh` en el servidor de todos modos, o si preferís no
  agregar Node.js como dependencia nueva.
- **Node.js** (`node/server.js`) — conviene si el servidor ya tiene Node.js
  o si preferís no instalar PowerShell en Linux. Ver el aviso sobre Sybase
  más abajo antes de elegir esta opción si el flow de Alta de Plazo Fijos
  es imprescindible desde el día uno.

### Opción A: backend PowerShell

Requisitos en el servidor:

- **PowerShell 7+ para Linux** (`pwsh`) — no es Windows PowerShell 5.1, hay
  que instalar el paquete de Microsoft para tu distro
  ([instrucciones oficiales](https://learn.microsoft.com/powershell/scripting/install/installing-powershell-on-linux)).
- **unixODBC** (`apt install unixodbc` / `yum install unixODBC`) si el flow
  de Alta de Plazo Fijos va a correr — necesita un driver ODBC para Sybase/SAP
  ASE instalado en la máquina (típicamente **FreeTDS** en Linux, con su
  propio `Driver=` distinto al de Windows). Ajustar el connection string en
  Parametría de acuerdo al driver instalado — ver "Módulo de parametría".
- Conectividad de red hacia el core bancario, el servidor Sybase y el
  Domain Controller de Active Directory (mismos hosts/puertos que en
  Windows).

Pasos:

1. Copiar el repo al servidor (por ejemplo `/opt/apicore`).
2. Tener una base MariaDB 10 accesible, aplicar `deploy/mariadb-schema.sql`
   y completar `db.local.json` en la raíz del repo con los datos de
   conexión — ver "Base de datos (MariaDB)" más abajo para el paso a paso
   completo (este archivo no viaja con el repo).
3. Instalar el servicio con **`deploy/apicore.service`** (unidad
   systemd — corre `server.ps1` como usuario sin privilegios, reinicia solo
   si se cae, y solo escucha en `127.0.0.1:8787`, nunca expuesto directo a
   la red). El archivo trae los pasos de instalación en su propio
   comentario.
4. Publicarlo con **`deploy/nginx-apicore.conf`** (reverse proxy
   nginx → `127.0.0.1:8787`, probado contra nginx 1.18). Incluye un bloque
   HTTPS comentado para producción — recomendado, porque el login manda la
   contraseña de AD en el body del POST.

#### Notas específicas de RHEL/CentOS/Rocky/Alma (backend PowerShell)

- **Paquetes**: `pwsh` viene del repo de Microsoft
  (`sudo dnf install -y https://packages.microsoft.com/config/rhel/<versión>/packages-microsoft-prod.rpm`
  y después `sudo dnf install -y powershell` — ver la
  [guía oficial](https://learn.microsoft.com/powershell/scripting/install/install-rhel)
  para el número de versión de RHEL exacto). `nginx` está en el repo
  AppStream (`sudo dnf install -y nginx`). Para el driver de Sybase:
  `sudo dnf install -y unixODBC freetds` (freetds puede requerir el repo
  EPEL: `sudo dnf install -y epel-release` antes).
- **Ubicación del config de nginx**: RHEL no trae `sites-available`/
  `sites-enabled` por defecto (la convención stock es `/etc/nginx/conf.d/`,
  que `nginx.conf` ya incluye entero) — **pero en este servidor de
  producción sí se usa el patrón `sites-available`/`sites-enabled`** (el
  mismo que Debian/Ubuntu, configurado a mano acá para tener todos los
  sitios ordenados de la misma forma): los `.conf` originales de cada sitio
  viven en `/etc/nginx/sites-available/`, y lo que nginx realmente carga es
  `/etc/nginx/sites-enabled/`, donde cada sitio activo es un symlink al
  `.conf` real. Para este deploy:
  ```bash
  sudo cp deploy/nginx-apicore.conf /etc/nginx/sites-available/apicore.conf
  sudo ln -s /etc/nginx/sites-available/apicore.conf /etc/nginx/sites-enabled/apicore.conf
  sudo nginx -t && sudo systemctl reload nginx
  ```
  Para dar de baja el sitio sin perder el `.conf` (por si hay que
  reactivarlo después): `sudo rm /etc/nginx/sites-enabled/apicore.conf &&
  sudo systemctl reload nginx` — el original en `sites-available/` queda
  intacto. (Si en algún otro servidor no está armado este patrón y se usa
  el `conf.d/` stock de RHEL, copiar `deploy/nginx-apicore.conf` directo a
  `/etc/nginx/conf.d/apicore.conf`, sin symlink, alcanza igual.)
- **SELinux** (la causa más común de "nginx anda pero da 502"): por
  default, el dominio de nginx (`httpd_t`) tiene bloqueado hacer conexiones
  salientes a puertos no estándar — incluido el `proxy_pass` hacia
  `127.0.0.1:8787` de este mismo backend. Sin este paso, nginx devuelve
  **502 Bad Gateway** aunque el backend esté corriendo bien:
  ```bash
  sudo setsebool -P httpd_can_network_connect 1
  ```
  (`getenforce` para confirmar si SELinux está en `Enforcing`; `sudo tail -f
  /var/log/audit/audit.log | grep denied` mientras probás el sitio, si algo
  más queda bloqueado).
- **firewalld**: por default bloquea el tráfico entrante a 80/443 desde
  afuera del propio servidor:
  ```bash
  sudo firewall-cmd --permanent --add-service=http
  sudo firewall-cmd --permanent --add-service=https   # si vas a usar el bloque TLS
  sudo firewall-cmd --reload
  ```

### Opción B: backend Node.js

Todo el código vive en `node/` — ver "Backend Node.js (`node/`)" un poco más
abajo para el detalle de qué está portado y qué no.

Requisitos en el servidor:

- **Node.js 18 o superior** (usa `fetch` global — no hace falta instalar
  ningún paquete HTTP client aparte). En RHEL/CentOS/Rocky/Alma:
  `sudo dnf module install -y nodejs:20` (o el módulo LTS disponible en tu
  versión); en Debian/Ubuntu, el paquete `nodejs` del repo del sistema suele
  quedar viejo — conviene el repo de [NodeSource](https://github.com/nodesource/distributions).
- Conectividad de red hacia el core bancario y el Domain Controller de
  Active Directory (igual que la Opción A). Sybase queda aparte — ver el
  aviso de abajo.

Pasos:

1. Copiar el repo al servidor (por ejemplo `/opt/apicore`).
2. `cd /opt/apicore/node && npm install --omit=dev` (instala
   `ldapts` y `mysql2`).
3. Tener una base MariaDB 10 accesible (en el mismo server o en otro),
   aplicar `deploy/mariadb-schema.sql` y completar `db.local.json` en la
   **raíz del repo** con los datos de conexión — ver "Base de datos
   (MariaDB)" más abajo para el paso a paso completo. Ahí es donde viven
   usuarios/roles, config de AD, perfiles de conexión y parametría —
   la misma base que usa el backend PowerShell, no hace falta una por
   backend.
4. Instalar el servicio con **`deploy/apicore-node.service`**
   (unidad systemd — corre `node server.js` como usuario sin privilegios,
   solo escucha en `127.0.0.1:8787`). El archivo trae los pasos de
   instalación en su propio comentario.
5. Publicarlo con **`deploy/nginx-apicore-node.conf`** (reverse
   proxy nginx → `127.0.0.1:8787`, probado contra nginx 1.18/1.24). Incluye
   un bloque HTTPS comentado para producción.

Las mismas notas de RHEL de la Opción A aplican tal cual acá (SELinux
`httpd_can_network_connect`, firewalld, `conf.d/` en vez de
`sites-available`) — son cosas de nginx, no cambian según el backend.

### Conexión a Sybase en el backend Node.js

A diferencia del backend PowerShell (ODBC directo vía `System.Data.Odbc`),
Node.js no tiene ningún driver ODBC/Sybase maduro y mantenido, y SAP no
provee ningún binding oficial de Node.js para su Open Client/Server ("OCS",
el sucesor de Sybase OpenClient) — sí para Python, Perl y PHP. La solución
implementada en `node/lib/sybaseClient.js` es invocar **`isql`** (la
herramienta de línea de comandos que trae el OCS) **como subproceso** por
cada query, y parsear su salida.

**Requisitos en el servidor** (además de lo que ya pide la Opción B más
arriba):

- SAP OCS instalado (probado contra OCS 16.0) — el instalador deja todo en
  `/opt/sap` por default (configurable, ver más abajo). No hace falta
  `unixODBC` ni ningún driver ODBC: `sybaseClient.js` habla directo con
  `isql`.
- El archivo `interfaces` de Sybase **no hace falta que tenga el server
  registrado** — `sybaseClient.js` conecta directo por `host:puerto`,
  tomándolos del mismo `NetworkAddress=host,puerto` que ya tiene el
  `connectionString` de Parametría (no hay que duplicar esa configuración
  en ningún otro lado).

**Variables de entorno** (todas opcionales, con default para una instalación
estándar en `/opt/sap`):

| Variable | Default | Para qué |
|---|---|---|
| `SYBASE_HOME` | `/opt/sap` | Raíz de la instalación del OCS |
| `SYBASE_OCS_DIR` | `OCS-16_0` | Subcarpeta de la versión del OCS instalada |
| `SYBASE_ISQL_PATH` | `$SYBASE_HOME/$SYBASE_OCS_DIR/bin/isql` | Ruta al binario, por si no sigue la convención de carpetas de arriba |
| `SYBASE_ENV_SCRIPT` | `$SYBASE_HOME/SYBASE.sh` | Script que arma el entorno del OCS (`SYBASE`/`SYBASE_OCS`/`PATH`/`LD_LIBRARY_PATH`, incluida `lib3p64/`, donde vive la librería de cifrado del login) — `sybaseClient.js` lo "sourcea" en un `bash -c` antes de invocar `isql`, en vez de reconstruir esas variables a mano (armarlas a mano y olvidarse de `lib3p64/` es justo lo que rompía el login con `CS-LIBRARY error: comn_cryptolib_load()... Failed to load library`) |
| `SYBASE_LANG` | `en_US.UTF-8` | Locale que se le fuerza a `isql` — sin esto falla con "context allocation routine failed... localization files" si el `LANG` del sistema (ej. `es_ES.UTF-8`) no está en `locales.dat` del OCS |
| `SYBASE_ISQL_TIMEOUT_MS` | `30000` | Corta y mata el proceso `isql` si no respondió en ese tiempo |
| `SYBASE_ISQL_WIDTH` | `8000` | Ancho de pantalla que se le pide a `isql` (`-w`) — evita que una tabla ancha se corte en varias líneas y rompa el parseo |

Para setearlas, agregá líneas `Environment=` a `deploy/apicore-node.service`
(por ejemplo `Environment=SYBASE_LANG=es_AR.UTF-8`) y
`sudo systemctl daemon-reload && sudo systemctl restart apicore-node`.

**Trade-offs conocidos de este enfoque** (aceptados, no son bugs — están
documentados también como comentario en el propio `sybaseClient.js`):

- La contraseña de Sybase viaja como argumento de línea de comandos (`-P`)
  del proceso `isql` mientras corre esa query puntual — visible vía
  `ps aux`/`/proc/<pid>/cmdline` para cualquier otro usuario con acceso al
  mismo servidor durante esa ventana. Si esto es inaceptable en tu
  organización, la alternativa es restringir `hidepid=2` en `/proc` a nivel
  de sistema operativo.
- El parseo de la tabla de resultados de `isql` es por posición de columna
  (usa la línea de guiones para ubicar cada columna) — funciona bien con
  los datos típicos de esta app (códigos de cuenta, DNI, montos), pero un
  valor con salto de línea embebido rompería el parseo.
- Solo se parsea el primer result set de la query — los flows de este repo
  hacen un único `SELECT` por step SQL, no hace falta más.

**Verificar la conectividad antes de correr un flow real:**

```bash
source /opt/sap/SYBASE.sh
LANG=en_US.UTF-8 isql -S<host>:<puerto> -U<usuario> -P<clave>
1> select getdate()
2> go
```

Si devuelve la fecha/hora del servidor, la conectividad de base está OK.
El botón **"Probar conexión"** de Parametría en la propia app hace
exactamente esta misma prueba (usando el `connectionString` ya guardado),
así que una vez configurado no hace falta repetir esto a mano.

### Backend Node.js (`node/`)

Port completo del backend a Node.js (sin dependencias de frameworks web —
usa el módulo `http` nativo, igual de "a mano" que el router de
`server.ps1`), pensado para el mismo contrato de API que ya consume
`wwwroot/app.js`:

```
node/
  server.js              Entry point: mismas rutas /api/* + estáticos que server.ps1
  package.json           Dependencias externas: ldapts (bind LDAP), mysql2 (MariaDB)
  scripts/
    migrate-json-to-mariadb.js  Migración única de *.local.json a MariaDB, ver "Base de datos (MariaDB)"
    repair-dbn-consulta-summaries.js  Reparación única del ArchivoOK de corridas viejas de "Transferencia DEBIN - File" (dry-run por default, --apply para aplicar)
    import-dbn-consulta.js            Carga a dbn_consulta las transferencias de un -consulta-debin-solo.csv que quedó solo como archivo (dry-run por default, --apply para cargar)
    duplicadas-debin.js               CSV de transferencias DEBIN realizadas más de una vez (mismo CUIT de débito y comprobante) para pedir la devolución; lee files/*-consulta-debin-solo.csv
  lib/
    jsonPath.js               Port de modules/JsonPath.psm1
    variableSubstitution.js   Port de modules/VariableSubstitution.psm1
    flowStore.js              Port de modules/FlowStore.psm1
    flowEngine.js             Port de modules/FlowEngine.psm1 (fetch en vez de HttpClient)
    sybaseClient.js           Sin equivalente PowerShell — conecta a Sybase vía isql (subproceso), ver "Conexión a Sybase en el backend Node.js" arriba
    mariadbClient.js          Pool de conexiones a MariaDB (mysql2/promise), ver "Base de datos (MariaDB)"
    dbConfigStore.js          Lee db.local.json (conexión a MariaDB + clave de cifrado)
    cryptoUtil.js             Cifra/descifra campos sensibles (AES-256-GCM), ver "Campos cifrados"
    profileStore.js           Perfiles — en MariaDB (ver "Base de datos (MariaDB)")
    parametriaStore.js        Parametría — en MariaDB (ídem)
    securityStore.js          Usuarios/roles/config de AD — en MariaDB (ídem); login LDAP con ldapts, sesiones en memoria
    processedOperationsStore.js  Antiduplicado — en MariaDB (ídem)
    debinOutputStore.js       Registro en MariaDB (dbn_out/dbn_consulta) del contenido de dbnout-/dbnconsulta-...csv, ver "Archivos de salida (files/)"
    conciliacionIbs.js        Cruce de altas de Plazo Fijo contra el extracto de IBS, ver "Conciliación con IBS"
```

`jsonPath.js`, `variableSubstitution.js`, `flowStore.js`, `flowEngine.js` y
`sybaseClient.js` son ports 1:1 de su `.psm1` equivalente (mismo
comportamiento, mismos nombres de campo en las respuestas JSON) — se
verificó ejecutando el mismo flow HTTP de punta a punta (login LDAP real,
extractVariables, omitIfNull, OAuth2, guardado de archivos) contra un
servidor de prueba, y además con el `wwwroot/app.js` real corriendo en un
navegador sin ningún cambio.

### Backend PowerShell (`modules/`)

El backend PowerShell (`server.ps1` + `modules/*.psm1`) usa la **misma**
MariaDB que el backend Node.js para usuarios/roles, config de AD, perfiles,
parametría, el registro antiduplicado y el registro de dbnout-/dbnconsulta-
(ver "Base de datos (MariaDB)" más abajo) — los dos backends son
intercambiables contra la misma instalación para estas 6 cosas, además de
`Flows/` y el contrato HTTP con `wwwroot/app.js`, que ya compartían.
PowerShell no tiene un driver nativo para MariaDB (a diferencia de Sybase,
que sí tiene ODBC vía `System.Data.Odbc`) ni una clase de AES-GCM en su
biblioteca estándar (`System.Security.Cryptography.AesGcm` recién existe en
.NET moderno, no en .NET Framework) — se usan dos librerías .NET
vendorizadas para esto:

```
modules/
  MariaDbClient.psm1     Cliente MariaDB (MySqlConnector) — Get-DbConfig/Get-EncryptionKey (lee db.local.json), Invoke-DbQuery/Invoke-DbNonQuery/New-DbConnection
  CryptoUtil.psm1        Cifra/descifra campos sensibles (AES-256-GCM vía BouncyCastle.Cryptography) — mismo formato y clave que node/lib/cryptoUtil.js
  DebinOutputStore.psm1  Registro en MariaDB (dbn_out/dbn_consulta) del contenido de dbnout-/dbnconsulta-...csv
  lib/
    desktop/             DLLs para Windows PowerShell 5.1 (.NET Framework): MySqlConnector.dll (build net461) + System.Buffers/System.Memory/System.Numerics.Vectors/System.Runtime.CompilerServices.Unsafe/System.Threading.Tasks.Extensions (paquetes que le agregan Span<T>/Memory<T> a .NET Framework) + BouncyCastle.Cryptography.dll
    core/                DLLs para pwsh 7+: MySqlConnector.dll (build net6.0) + BouncyCastle.Cryptography.dll — autocontenidas, sin dependencias extra
  scripts/
    Migrate-JsonToMariaDb.ps1  Migración única de *.local.json a MariaDB — equivalente PowerShell de node/scripts/migrate-json-to-mariadb.js, para instalaciones sin Node.js
```

`MariaDbClient.psm1` elige qué carpeta de `lib/` cargar según
`$PSVersionTable.PSEdition` ("Desktop" = Windows PowerShell 5.1, "Core" =
pwsh 7+) — mismo criterio en `CryptoUtil.psm1`. Los placeholders de una
consulta van con `?` en orden (MySqlConnector soporta ese estilo además del
`@nombre` que es el suyo propio), igual que ya usa `mariadbClient.js` del
lado Node — las consultas SQL de los dos backends son prácticamente
idénticas.

**Cifrado cruzado entre los dos backends:** `CryptoUtil.psm1` produce
exactamente el mismo formato guardado (`iv:authTag:ciphertext` en
hexadecimal) que `cryptoUtil.js`, con la misma clave (`encryptionKey` en
`db.local.json`) — un valor cifrado por un backend lo descifra el otro sin
problema. Verificado cifrando en un backend y descifrando en el otro (y
viceversa) contra los mismos bytes.

> **Login contra Active Directory en Linux:** tanto el bind LDAP de
> PowerShell (`System.DirectoryServices.Protocols`) como el de Node.js
> (`ldapts`) son multiplataforma — el login funciona igual contra el mismo
> Domain Controller sin importar qué backend elijas. Si el Domain
> Controller usa un certificado de una CA interna y tildás "Usar LDAPS
> (SSL)" en la config de AD, esa CA tiene que estar en el almacén de
> confianza del servidor Linux o el bind va a fallar por certificado no
> confiable.

> **Un usuario a la vez:** como dice "Limitaciones conocidas" más abajo,
> ninguno de los dos backends está pensado como servicio con muchos
> usuarios concurrentes ejecutando flows largos al mismo tiempo. Si varias
> personas van a usar este deployment Linux a la vez, tenerlo en cuenta.

### Base de datos (MariaDB)

Los dos backends (PowerShell y Node.js) guardan usuarios/roles, la
configuración de Active Directory, perfiles de conexión, parametría, el
registro antiduplicado y el registro de dbnout-/dbnconsulta- en **MariaDB
10** en vez de en archivos JSON locales — la misma base sirve a los dos, no
hace falta una por backend. Pensado originalmente para un deployment en
RHEL 8 (backend Node.js) con MariaDB ya instalada en el mismo servidor,
pero aplica igual si corrés el backend PowerShell (Windows o Linux vía
`pwsh`).

**1. Crear la base y el usuario de MariaDB** (una sola vez, con las
credenciales que decidas usar):

```sql
CREATE DATABASE apicore CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'apicore'@'localhost' IDENTIFIED BY 'elegí-una-contraseña';
GRANT ALL PRIVILEGES ON apicore.* TO 'apicore'@'localhost';
FLUSH PRIVILEGES;
```

**2. Aplicar el schema** (`deploy/mariadb-schema.sql` — crea las tablas y
precarga los 3 roles válidos):

```sh
mysql -u apicore -p apicore < deploy/mariadb-schema.sql
```

**3. Configurar la conexión**: copiá `db.sample.json` a `db.local.json`
(en la raíz del repo, **nunca se versiona** — está en `.gitignore`) y
completá host/puerto/base/usuario/contraseña reales, más una clave de
cifrado (`encryptionKey`, ver más abajo):

```json
{
  "host": "127.0.0.1",
  "port": 3306,
  "database": "apicore",
  "user": "apicore",
  "password": "elegí-una-contraseña",
  "encryptionKey": "generar-con-el-comando-de-abajo"
}
```

`encryptionKey` es la clave (AES-256, 32 bytes en hexadecimal) que cifra
los secretos guardados en la base — ver "Campos cifrados" más abajo. Se
genera una sola vez con:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

**Guardala con el mismo cuidado que una contraseña de producción: si se
pierde, los valores ya cifrados en la base quedan irrecuperables** (no hay
clave maestra de respaldo ni forma de "resetearla" sin perder esos datos —
solo se podría volver a cargar esos campos a mano desde la UI). Mientras no
guardes ningún secreto (contraseña de Sybase, client secret, etc.), la app
funciona igual sin `encryptionKey` configurada; el error recién aparece
cuando de verdad hace falta cifrar o descifrar algo.

**4. Migrar los datos que ya hubiera** en los `*.local.json` viejos (si es
una instalación nueva sin esos archivos, este paso no hace nada y no rompe
nada). Con el backend Node.js (instala `mysql2` de paso):

```sh
cd node
npm install
node scripts/migrate-json-to-mariadb.js
```

O con el backend PowerShell (no requiere Node.js, mismo comportamiento):

```powershell
pwsh modules/scripts/Migrate-JsonToMariaDb.ps1
```

Cualquiera de los dos scripts migra las 4 fuentes (`security.local.json`,
`profiles.local.json`, `parametria.local.json`,
`logs/processed-operations.json`) — no hace falta correr los dos, alcanza
con uno. Son seguros de correr más de una vez (usuarios/perfiles se
upsertean por su clave, las operaciones procesadas tienen una `UNIQUE KEY`
que evita duplicados) — no borran ni modifican los archivos `*.local.json`
originales, así que quedan de respaldo hasta que confirmes que todo
funciona bien contra MariaDB.

**Tablas** (ver `deploy/mariadb-schema.sql` para el detalle completo de
columnas):

- **`usuarios`** — un registro por usuario habilitado en la app
  (`username`, `display_name`, `enabled`). Nunca guarda contraseña: la app
  autentica contra Active Directory (bind LDAP puntual, ver "Módulo de
  seguridad" más abajo) — es un allowlist de qué cuentas de AD pueden
  entrar y con qué rol, no un almacén de credenciales.
- **`rol`** — los 3 roles válidos (`admin`/`operador`/`lectura`), fila fija
  precargada por el schema.
- **`rol_usuarios`** — relación usuarios↔rol con tabla intermedia, pero
  `usuario_id` es su `PRIMARY KEY`: fuerza como máximo una fila por
  usuario, o sea **un solo rol por usuario** — mismo comportamiento que
  antes (un rol plano por usuario en el JSON), solo que normalizado.
- **`configuracion_ad`** — server/port/useSsl/domain del Domain Controller
  contra el que se autentica el login. Fila única (`id = 1`).
- **`parametria`** — valores fijos por categoría de cuenta (Cuenta
  Corriente/Caja de Ahorro/Plazo Fijo) + conexión Sybase. Fila única
  (`id = 1`), mismo criterio que `configuracion_ad`. `sybase_password`
  cifrada — ver "Campos cifrados" más abajo.
- **`perfiles`** — perfiles de conexión (`baseUrl`/`novaBaseUrl`/auth/
  certificado cliente), `name` como clave única. Los campos OAuth2
  avanzados que la UI no expone (`tokenParams`, `tokenHeaders`, etc. — ver
  "Limitaciones conocidas") se guardan en una columna `token_extra_json`
  (JSON) en vez de tener una columna sparse por cada uno; `profileStore.js`
  los aplana de vuelta al nivel superior del objeto perfil al leer, así el
  resto del código (`flowEngine.js`) no nota la diferencia. `client_id`/
  `client_secret`/`client_cert_passphrase` cifrados — ver "Campos
  cifrados" más abajo.
- **`operaciones_procesadas`** — registro antiduplicado (`cuit` +
  `numero_comprobante` ya procesados). `UNIQUE KEY (cuit,
  numero_comprobante)` — mismo criterio de deduplicación que antes usaba
  una `Map` en memoria sobre el archivo completo, ahora resuelto con una
  sola consulta SQL en vez de traer todo el archivo a memoria en cada
  chequeo. Para "Alta de Plazo Fijos - File" también guarda `caja_ahorro`
  (cuenta usada para fondear el plazo fijo), `importe_neto`,
  `fecha_vencimiento` y `apellido_nombre` (mismos valores que
  `pfout-...csv`, devueltos por el banco al dar de alta), `operacion` y
  `tna` (también del archivo de **salida**, `pfout-...csv`/`pfDetailRows`:
  número de operación y tasa nominal anual que devolvió el banco), `monto`
  y `plazo` (`Monto`/`Plazo` tal como vinieron en el CSV de **entrada** —
  distintos de `importe_neto`/`fecha_vencimiento`/`operacion`/`tna`, que
  son lo que el banco calculó y devolvió), `tipo_circuito` (el valor de
  Circuito de esa fila) y
  `pf_pagado` (flag binario de si el plazo fijo se pagó — arranca siempre
  en 0 al registrar la operación; el flow "Pago de Plazo Fijos" es el
  "proceso posterior" que lo pasa a 1, ver más abajo), junto con
  `pf_pagado_en`/`pf_pagado_por`/`pf_pago_id_mensaje` (cuándo, quién y con
  qué IdMensaje se pagó — para la conciliación diaria de pagos; vacíos en
  los pagados antes de existir estas columnas) — vacíos/en 0 para
  cualquier otro flow que use esta tabla. Tiene un índice
  `(fecha_vencimiento, tipo_circuito, pf_pagado)` para que la búsqueda de
  "Pago de Plazo Fijos" no sea un full scan.
- **`dbn_out`** y **`dbn_consulta`** — registro en base del contenido de
  `dbnout-...csv`/`dbnconsulta-...csv` (ver "Archivos de salida (`files/`)"
  más abajo), una fila por fila del `.csv` correspondiente, con quién
  ejecutó la carga (`ejecutado_por`) y cuándo (`ejecutado_en`). `dbn_out` ya
  no recibe filas nuevas (dejó de generarse `dbnout-...csv`, ver más abajo)
  pero se deja la tabla tal cual por si hay historial viejo — toda esta
  descripción, salvo esa salvedad, vale igual para las dos tablas, porque
  `dbn_consulta` terminó con prácticamente las mismas columnas. Las dos
  guardan, como columnas propias, los datos del archivo de **entrada** de
  "Transferencia DEBIN - File" (`credito_cuit`, `credito_cbu`,
  `credito_titular` = CUIT/CBU/Nombre destino; `debito_cuit`, `debito_cbu`,
  `debito_titular` = CUIT/CBU/Nombre origen; `moneda`, `importe` = Monto;
  `id_comprobante` = Nro_Comprobante) y el resultado de la transferencia
  ORIGINAL (`codigo_respuesta`/`descripcion_respuesta`/`realizado` —en
  `dbn_consulta` con ese mismo nombre de columna en la tabla, aunque en el
  CSV/JS vengan como `codigoRespuestaTransferencia`/
  `descripcionRespuestaTransferencia` para no chocar con los
  `codigoRespuesta`/`descripcionRespuesta` de la consulta de estado, que
  son otra cosa). `dbn_out` además tiene `id_respuesta`, que en
  `dbn_consulta` es `id_operacion` (mismo valor, nombre distinto porque ahí
  pasa a ser el identificador que se usa para consultar el estado). En
  `dbn_consulta`, el resto de las ~58 columnas que trae la respuesta de
  "Consulta DEBIN (solo)" (ver `DEBIN_CONSULTA_COLUMNS` en
  `wwwroot/app.js`) se guardan enteras en `respuesta_json`, no una por
  columna — mismo criterio que `token_extra_json` en `perfiles`. Se llenan
  desde `POST
  /api/save-output` (`node/lib/debinOutputStore.js` /
  `modules/DebinOutputStore.psm1`, según el backend), en el mismo momento
  en que se guarda el `.csv` en `files/`; si el `INSERT` falla (ej.
  MariaDB no disponible en ese momento) no aborta la respuesta — el `.csv`
  ya se guardó bien, que es lo principal de ese endpoint — solo queda
  constancia del error en `logs/security.log`.

`node/lib/mariadbClient.js` mantiene un solo pool de conexiones
(`mysql2/promise`) para todo el proceso — se crea la primera vez que hace
falta y se reusa después, no una conexión nueva por request.

#### Campos cifrados

`node/lib/cryptoUtil.js` (backend Node.js) y `modules/CryptoUtil.psm1`
(backend PowerShell, ver "Backend PowerShell (`modules/`)" más arriba)
cifran estos campos con **AES-256-GCM** (cifrado autenticado: además de que
nadie pueda leer el valor con un `SELECT` directo, si algo se corrompe o se
edita a mano en la base, el descifrado lo detecta y tira un error en vez de
devolver datos truncados/corruptos en silencio) antes de guardarlos, y los
descifran al leerlos — el resto del código (`server.js`/`flowEngine.js` o
`server.ps1`/`FlowEngine.psm1`) sigue viendo el valor en texto plano de
siempre, sin enterarse de que está cifrado en la base. Mismo formato
guardado y misma clave en los dos backends (ver "Cifrado cruzado entre los
dos backends" más arriba):

- `parametria.sybase_password` (la contraseña real de la base bancaria).
- `perfiles.client_id`, `perfiles.client_secret`,
  `perfiles.client_cert_passphrase`.

El resto de los campos no está cifrado hoy: ni `apiKeyOrToken` (perfiles),
ni nada de `usuarios`/`configuracion_ad`/`operaciones_procesadas` — si hace
falta sumar alguno más a la lista, es agregarlo a `ENCRYPTED_FIELDS` en
`profileStore.js`/`ProfileStore.psm1` (o el equivalente en
`parametriaStore.js`/`ParametriaStore.psm1`, en los dos backends) y
ensanchar la columna en el schema si hace falta (el valor cifrado ocupa
~56 bytes más que el texto plano: `iv:authTag:ciphertext` en hexadecimal).

Cada valor cifrado usa un IV (vector de inicialización) al azar — cifrar el
mismo valor dos veces da un resultado distinto cada vez, a propósito (evita
que alguien con acceso de solo lectura a la base note qué perfiles
comparten la misma contraseña, por ejemplo). La clave es una sola para toda
la app (`encryptionKey` en `db.local.json`, ver arriba) — no una por campo
ni una por fila.

## Qué resuelve

- Login obligatorio contra **Active Directory** (la contraseña nunca se
  guarda) con administración local de usuarios y **roles**
  (admin/operador/lectura) que controlan quién puede ejecutar flows y quién
  puede administrar usuarios — ver "Módulo de seguridad" más abajo.
- Autenticación por **API Key** (header configurable), **Bearer token
  estático** u **OAuth2 client_credentials** (el servidor obtiene y cachea el
  `access_token` automáticamente antes de cada request).
- Flows multi-paso: cada paso es un request HTTP cuyo path, headers y body
  pueden usar variables (`{{variable}}`) provenientes de los inputs
  ingresados por el usuario o extraídas de la respuesta de un paso anterior.
- Log de ejecución paso a paso (estado, HTTP status, duración,
  respuesta/error) en la propia página, exportable a `.txt` desde el
  navegador. La respuesta que la página muestra corta a los 200.000
  caracteres (antes 800; se subió porque algunas respuestas con muchas
  cuentas superan ampliamente los 800); el
  detalle completo de cada request/response de negocio (no de la
  obtención de token) queda siempre entero, sin cortar, en su propio
  archivo bajo `logs/http/` — ver "Logs en disco" más abajo.
- Gestión de "perfiles" de conexión desde la UI web (nombre, URL base, tipo de
  autenticación, ApiKey/Bearer estático y los campos básicos de OAuth2 —
  `tokenUrl`/`clientId`/`clientSecret`), guardados en MariaDB. Los campos de
  OAuth2 más avanzados (`tokenParams`, `tokenHeaders`, etc., ver más abajo)
  todavía no tienen UI propia.
- Botón **"Probar token"** para verificar la obtención del token OAuth2 sin
  ejecutar ningún flow de negocio.
- Los flows viven en archivos JSON junto al script: se pueden editar,
  agregar o distribuir sin tocar código. Los cambios en `Flows/` se ven
  apenas se recarga la página (no hace falta reiniciar el servidor).

## Estructura del proyecto

```
server.ps1              Entry point: HttpListener + rutas /api/* + estáticos
Iniciar.bat             Doble click para arrancar sin lidiar con la política de ejecución de PowerShell
modules/
  JsonPath.psm1          Navegación de JSON por notación de puntos ("data.balance", "items[0].id")
  VariableSubstitution.psm1  Reemplazo de {{variable}} en templates
  MariaDbClient.psm1     Cliente MariaDB (ver "Backend PowerShell (modules/)")
  CryptoUtil.psm1        Cifra/descifra campos sensibles (AES-256-GCM, ver "Campos cifrados")
  ProfileStore.psm1      Perfiles — en MariaDB (ver "Base de datos (MariaDB)")
  ParametriaStore.psm1   Parametría — en MariaDB (ídem)
  FlowStore.psm1         Lee todos los Flows/*.json
  FlowEngine.psm1        Ejecuta un flow paso a paso, incluye el caché de token OAuth2
  SecurityStore.psm1     Login (AD) + sesiones + usuarios/roles + auditoría (ver "Módulo de seguridad")
  ProcessedOperationsStore.psm1  Registro de operaciones ya procesadas, evita duplicados (ver "Prevención de operaciones duplicadas")
  DebinOutputStore.psm1  Registro en MariaDB (dbn_out/dbn_consulta) del contenido de dbnout-/dbnconsulta-...csv
  lib/                   DLLs vendorizadas (MySqlConnector, BouncyCastle.Cryptography — ver "Backend PowerShell (modules/)")
  scripts/
    Migrate-JsonToMariaDb.ps1  Migración única de *.local.json a MariaDB
node/                    Backend Node.js alternativo (ver "Backend Node.js (node/)")
wwwroot/
  index.html, app.js, styles.css   Front-end (vanilla JS, sin build step) — compartido por los dos backends
deploy/
  apicore.service         Unidad systemd, backend PowerShell (ver "Instalación en Linux")
  nginx-apicore.conf      Reverse proxy nginx, backend PowerShell (ver "Instalación en Linux")
  apicore-node.service    Unidad systemd, backend Node.js (ver "Instalación en Linux")
  nginx-apicore-node.conf Reverse proxy nginx, backend Node.js (ver "Instalación en Linux")
  mariadb-schema.sql      DDL de las tablas de MariaDB (ver "Base de datos (MariaDB)") — compartido por los dos backends
Flows/                   *.json de flows (ver "Cómo definir un flow nuevo") — compartido por los dos backends
files/                   Archivos de salida pfout-/pfouterror-/dbnouterror-/dbnconsulta-... (no versionado, se crea solo)
db.sample.json           Plantilla de conexión a MariaDB + clave de cifrado (ver "Base de datos (MariaDB)") — compartida por los dos backends
```

## Módulo de seguridad (login + Active Directory + roles)

Toda la app queda detrás de un login: al abrir `http://localhost:8787/` se
muestra una pantalla de usuario/contraseña antes de mostrar flows, perfiles o
cualquier otra cosa. La contraseña **nunca se guarda** en ningún archivo ni se
loguea — se usa un instante para validarla contra Active Directory (bind
LDAP) y se descarta. Lo que la app sí guarda localmente es, para cada
usuario habilitado, su nombre de cuenta de AD y qué **rol** tiene acá adentro.

### Configuración inicial

1. Con la base MariaDB ya creada y el schema aplicado (ver "Base de datos
   (MariaDB)"), la tabla `configuracion_ad` arranca con todos los campos
   vacíos (fila singleton `id = 1`).
2. Completá los datos del Domain Controller contra el que validar
   contraseñas — **no hace falta que la máquina donde corre ApiCore esté
   unida al dominio**, alcanza con que llegue por red al DC (mismo criterio
   que la conexión a Sybase: apuntás a un host/puerto puntual, no se asume
   nada del entorno) — desde la propia UI (botón "Usuarios..." en el
   header, solo visible para rol `admin`) o con un `UPDATE` directo a
   `configuracion_ad` (`server`, `port`, `use_ssl`, `domain`). `port`/
   `use_ssl` también se pueden dejar en `389`/`0` para LDAP simple; para
   LDAPS usá `port = 636, use_ssl = 1`.
3. **Bootstrap del primer administrador:** con la tabla `usuarios` vacía, el
   primer login que valide correctamente contra AD se da de alta
   automáticamente como el primer usuario, con rol `admin` — así no hace
   falta insertar filas a mano para crear el primer usuario. Una vez que
   existe al menos un usuario, este atajo deja de aplicar: a partir de ahí,
   un usuario que no esté dado de alta (o que esté deshabilitado) no puede
   entrar aunque su contraseña de AD sea correcta, tenga que darlo de alta
   un admin desde el panel "Usuarios...".
4. Los pasos siguientes (agregar más usuarios, cambiar roles, reconfigurar la
   conexión AD) se hacen desde la propia UI: botón **"Usuarios..."** en el
   header, visible solo para rol `admin`.

### Roles

| Rol | Puede ejecutar flows (`POST /api/run`) | Puede administrar usuarios/AD | Puede ver/editar Parametría |
|---|---|---|---|
| `admin` | Sí | Sí | Sí |
| `operador` | Sí | No | **No** |
| `lectura` | **No** (ve flows y perfiles, pero el botón "Ejecutar flow" queda deshabilitado y el servidor rechaza `/api/run` con 403 igual si se lo llama directo) | No | **No** |
| `conciliador` | **No** (no ve flows ni perfiles) | No | **No** |

**Perfiles de conexión** (ver y elegir el perfil, crear, editar, eliminar y
"Probar token"): solo `admin` (`GET`/`POST`/`DELETE /api/profiles` y
`POST /api/test-token` responden 403 a los demás). El admin marca un perfil como
**predeterminado** (casilla en el formulario del perfil); `operador` ejecuta los
flows siempre con ese perfil, sin verlo ni elegirlo — el servidor lo fuerza
aunque se mande otro nombre. Si no hay ninguno marcado y hay un solo perfil, se
usa ese. Para bases ya creadas:
`ALTER TABLE perfiles ADD COLUMN IF NOT EXISTS predeterminado TINYINT(1) NOT NULL DEFAULT 0;`.

El rol `conciliador` solo usa las conciliaciones: **Conciliación con IBS**,
**Conciliación Loop** y **Conciliación FX** (conciliar, cargar los archivos de
BankService, exportar excepciones, bajar el PDF y generar el archivo
dbnconsulta). Al entrar abre la Conciliación Loop; el panel izquierdo muestra
solo las conciliaciones y el menú solo "Cerrar sesión". No puede consultar en masa el estado de los
DEBIN "sin estado" (eso ejecuta el flow "Consulta DEBIN"). El servidor rechaza
con 403 cualquier otra ruta de la API y lo deja en el log de seguridad
(`RUTAS_CONCILIADOR` en `node/lib/securityStore.js`). Para bases ya creadas:
`INSERT IGNORE INTO rol (nombre) VALUES ('conciliador');`. Solo backend Node.js.

Parametría (botón "Parametría..." en el header, `GET`/`POST /api/parametria`
y `POST /api/test-sybase`) es **exclusiva de `admin`** — trae valores de
cuenta y, sobre todo, la contraseña de Sybase (que nunca se manda de vuelta
al navegador, pero sí se puede pisar sin verla). `operador` puede correr
flows y usar el botón **"Probar token"** (prueba la obtención del token
OAuth2 del perfil elegido — no tiene relación con Parametría) con
normalidad; el botón "Parametría..." directamente no se le muestra, y el
servidor rechaza esas tres rutas con 403 igual si se llaman directo.

Los roles están fijos en
`Test-RoleCanRunFlow`/`Test-RoleCanManageUsers`/`Test-RoleCanManageParametria`
(`modules/SecurityStore.psm1`, con el mismo criterio en
`node/lib/securityStore.js` para el backend Node.js) — no hay UI para
inventar roles nuevos ni para restringir un rol a un subconjunto de flows
todavía, aunque el código queda en un único lugar para agregarlo si hiciera
falta. La app nunca deja sin ningún admin habilitado: no se puede eliminar,
deshabilitar, ni sacarle el rol de admin al último administrador habilitado
(tanto desde la UI como llamando a `/api/users` directo).

### Sesiones

Al loguearse, el servidor genera un token (32 bytes al azar) y lo guarda en
memoria (`$Global:SecuritySessions`, se pierde si se reinicia el servidor —
mismo criterio que el caché de token OAuth2 de los perfiles) con una
expiración de 8 horas. La UI lo guarda en `sessionStorage` (se pierde si se
cierra la pestaña/navegador, a propósito para una app que mueve plata — no
en `localStorage`) y lo manda como `Authorization: Bearer <token>` en cada
llamada a `/api/*` (`apiFetch` en `wwwroot/app.js`). Un 401 en cualquier
llamada limpia la sesión del lado del cliente y vuelve a mostrar la pantalla
de login.

En cada request autenticado, el servidor no solo mira si el token existe:
vuelve a consultar la base y confirma que ese usuario siga habilitado y
toma su rol **actual** (no el que tenía al momento del login) —
si un admin deshabilita a alguien, le cambia el rol, o lo elimina, eso tiene
efecto inmediato en la próxima request de esa sesión, sin esperar a que el
token expire ni a que la persona vuelva a loguearse.

### Auditoría

`logs/security.log` (mismo directorio que `logs/http/`, no versionado)
registra, con fecha/hora: logins exitosos y fallidos (usuario, nunca la
contraseña), el bootstrap del primer admin, altas/bajas/ediciones de
usuarios (quién lo hizo y a quién), cambios en la configuración de AD,
ejecuciones de flow denegadas por rol, y **cada ejecución de un flow**
(usuario, rol, flow, perfil, y cuántos pasos terminaron ok/error) — para un
flow CSV, una línea por fila/operación, así queda trazado quién ejecutó
cada Plazo Fijo dado de alta, y cada archivo guardado en `files/` (nombre
del archivo y quién lo guardó, ver "Archivos de salida (`files/`)"). Nunca
incluye los inputs de la fila ni la respuesta del banco (pueden traer datos
bancarios reales); el detalle completo de cada request/response de esa
operación puntual queda en su propio archivo bajo `logs/http/` (ver "Logs
en disco").

### Limitaciones conocidas

- La validación contra AD usa `System.DirectoryServices.Protocols` (LDAP
  puro, `Test-AdCredentials` en `modules/SecurityStore.psm1`) — funciona
  igual en Windows y en Linux/macOS, siempre que haya conectividad de red
  hacia el Domain Controller.
- Pensado originalmente para uso local en Windows (`http://localhost:...`),
  donde el token/login viajan por HTTP plano dentro de la propia máquina —
  aceptable en ese contexto. Si se expone en red (por ejemplo, el
  deployment Linux de "Instalación en Linux (nginx + systemd)"), usar el
  bloque HTTPS de `deploy/nginx-apicore.conf`/`deploy/nginx-apicore-node.conf`
  (según el backend) para que ese tráfico no viaje en claro entre el
  navegador y el servidor.

## Configurar perfiles de conexión

Los perfiles se completan desde la UI web (nombre, URL base, tipo de
autenticación, header/token de ApiKey o Bearer, campos básicos de OAuth2) y
se guardan en la tabla `perfiles` de MariaDB (ver "Base de datos
(MariaDB)").

Un uso típico es **un solo perfil** que le pega a los dos servidores de
testing que necesita algún flow (IBS-Link para "Alta de Plazo Fijos - File",
Nova-Link para "Transferencia DEBIN") — no uno por servidor. Ver "Un perfil,
más de un servidor (`novaBaseUrl`)" más abajo para el detalle de cómo un
flow elige a cuál de los dos le pega. Ejemplo del perfil de testing que ya
se usa hoy (tal como quedaría almacenado, en formato JSON equivalente):

```json
[
  {
    "name": "Testing",
    "baseUrl": "https://ibs-twapi03.voii.com.ar/ibsapi",
    "novaBaseUrl": "https://nova-link.voii.com.ar:7443",
    "authType": "OAuth2ClientCredentials",
    "tokenUrl": "https://ibs-twapi03.voii.com.ar/ibsapi/Token",
    "clientId": "",
    "clientSecret": "",
    "clientCertPfxPath": "",
    "clientCertPassphrase": ""
  }
]
```

`authType` acepta:

- `"ApiKey"` — usa `apiKeyHeaderName` + `apiKeyOrToken` como header fijo.
- `"Bearer"` — usa `apiKeyOrToken` como `Authorization: Bearer <valor>` fijo.
- `"OAuth2ClientCredentials"` — antes de cada request, el servidor pide un
  token y lo cachea en memoria (nunca en disco, se pierde si reiniciás el
  servidor) hasta ~30s antes de que venza. Todo el proceso de obtención del
  token es **parametrizable por perfil** — ver la próxima sección.

Podés completar `tokenUrl`/`clientId`/`clientSecret` desde el diálogo
"Nuevo.../Editar..." de la UI (elegí `OAuth2ClientCredentials` en "Tipo de
autenticación") — nunca pegues un secreto real en un archivo que se vaya a
commitear (ni en `Flows/*.json`, ni en `db.sample.json`). Los campos más
avanzados (`tokenParams`, `tokenHeaders`, `tokenAccessTokenPath`, etc.)
todavía no tienen UI propia — se guardan en la columna `token_extra_json`
de la tabla `perfiles` (ver "Backend Node.js (`node/`)" / "Backend
PowerShell (`modules/`)") y hoy solo se completan con un `UPDATE` directo a
MariaDB, o migrando un `profiles.local.json` viejo que ya los tuviera (ver
"Base de datos (MariaDB)").

### Un perfil, más de un servidor (`novaBaseUrl`)

Un flow normalmente arma la URL de cada step como `<baseUrl del perfil
seleccionado>` + `pathTemplate` — un solo servidor por perfil. Pero un flow
puede pedir que se use **otro** campo del perfil en vez de `baseUrl`, para
pegarle a un servidor distinto sin necesitar un perfil aparte (y sin el
riesgo de dejar seleccionado el perfil equivocado — nace de un error real:
ver "Flow 'Transferencia DEBIN'" más abajo):

- `baseUrlField` en el flow (ej. `"baseUrlField": "novaBaseUrl"`) — la URL de
  ese flow se arma con `<perfil>[baseUrlField]` en vez de `<perfil>.baseUrl`.
  Sin este campo (el caso de todos los flows salvo "Transferencia DEBIN"), es
  el comportamiento de siempre: `baseUrl`.
- `authOverride: "None"` en el flow — no manda el header de autenticación del
  perfil (ApiKey/Bearer/el token OAuth2) para ese flow en particular, aunque
  el perfil tenga configurado alguno de esos para el resto de los flows. Hace
  falta cuando el servidor alternativo se autentica de otra forma (ej. TLS
  mutuo, como Nova-Link) y no debería depender de un mecanismo de auth que ni
  siquiera es el suyo — si `tokenUrl` no responde, un flow con
  `authOverride: "None"` no se entera ni le importa.

Así, el mismo perfil "Testing" sirve tanto a "Alta de Plazo Fijos - File"
(contra `baseUrl`, con el token OAuth2 del perfil) como a "Transferencia
DEBIN" (contra `novaBaseUrl`, con el certificado cliente del perfil en vez
de un header) — completá `novaBaseUrl` (y, si hace falta, el certificado
cliente — ver la sección siguiente) en el mismo perfil que ya usás para el
resto, no hace falta crear uno nuevo.

Si el perfil seleccionado **no** tiene completo el campo que pide
`baseUrlField` (`novaBaseUrl` vacío, por ejemplo), el flow falla de
entrada con un mensaje explícito (`El perfil '...' no tiene configurado el
campo 'novaBaseUrl' — no se puede armar la URL para este flow.`) en vez de
una excepción críptica de red o de parseo de URL — ese mensaje queda tanto
en la UI como en el archivo de esa corrida bajo `logs/http/` (ver "Logs en
disco").

### Certificado cliente (TLS mutuo)

Un perfil puede además presentar un certificado cliente en la conexión TLS
(mTLS) — hoy hace falta para el flow "Transferencia DEBIN" contra Nova-Link,
que exige TLS mutuo. Se configura desde el diálogo "Nuevo.../Editar..." de la
UI, fieldset "Certificado cliente (TLS mutuo)":

- **Ruta al certificado** (`clientCertPfxPath`) — ruta a un archivo **`.pfx`/
  `.p12`** ya presente en el disco del servidor (la app no sube ni gestiona el
  archivo, solo lee esa ruta). A propósito **no** es un par certificado+clave
  en PEM: `X509Certificate2.CreateFromPemFile`, la forma "moderna" de cargar
  ese par, no existe en Windows PowerShell 5.1 (.NET Framework) — solo en
  .NET 5+ — y tira `no contiene ningún método llamado 'CreateFromPemFile'` si
  se usa ahí. El constructor `X509Certificate2(ruta, contraseña)` que carga un
  `.pfx` en cambio funciona igual en PS 5.1 y en pwsh 7+, así que es el único
  formato soportado. Si lo que entregaron es un par certificado+clave en PEM
  (o un `.yaml`/config que envuelve el certificado en vez de ser el
  certificado en sí), hay que empaquetarlo a `.pfx` antes de apuntar acá —
  por ejemplo con `openssl pkcs12 -export -in cert.crt -inkey key.key -out
  cert.pfx` — no hay conversión automática.
- **Contraseña del `.pfx`** (`clientCertPassphrase`) — casi todo `.pfx`
  exportado tiene una; si no tiene, se deja vacío. Igual que
  `apiKeyOrToken`/`clientSecret`, se deja vacío al editar el perfil para no
  cambiarla.

Dejar estos dos campos vacíos (el caso de cualquier perfil sin TLS mutuo,
como "Testing" antes de completar `clientCertPfxPath`) es exactamente el
comportamiento de antes: mismo
`fetch`/`HttpClient` de siempre. Un perfil **sin** certificado cliente nunca
se ve afectado por este cambio.

**El certificado solo se carga cuando el flow que se está corriendo
realmente lo necesita** (`authOverride: "None"` — hoy, únicamente los flows
de Transferencia DEBIN), no solo por tener `clientCertPfxPath` completo en
el perfil. Antes se intentaba cargar para **cualquier** uso de ese perfil,
incluida la obtención del token OAuth2 ("Probar token", o cualquier flow
como "Alta de Plazo Fijos - File" que ni siquiera toca Nova-Link): si la
ruta o la contraseña del `.pfx` estaban mal, el error (`mac verify
failure` — falla al verificar el MAC del PKCS#12 con esa contraseña, en
Node; una excepción de `X509Certificate2` en PowerShell) rompía también
esas otras cosas que no tenían nada que ver con el certificado. Con un solo
perfil sirviendo a los dos servidores (ver "Un perfil, más de un servidor"
más abajo), esto importa: "Testing" tiene casi siempre los dos mecanismos
de auth configurados a la vez.

Implementación (mismo comportamiento en los dos backends): en Node,
`node/lib/flowEngine.js` arma el request a mano con el módulo `https` nativo
en vez de con `fetch` cuando el perfil tiene `clientCertPfxPath` (fetch no
expone un client certificate sin pasar por un dispatcher de undici, no
siempre disponible como módulo público según la versión de Node) — usa las
opciones nativas `pfx`/`passphrase` de `https.request`, sin parsear nada a
mano. En PowerShell, `modules/FlowEngine.psm1` carga el certificado con
`New-Object X509Certificate2($pfxPath, $passphrase, ...Exportable)` y lo
agrega a `HttpClientHandler.ClientCertificates` — mismo constructor que
funciona en PS 5.1 y en pwsh 7+, sin necesidad de ningún workaround.

**Buscador de archivo** (botón "Buscar..." al lado del campo, solo visible
para `admin`): en vez de tipear la ruta a mano, navega una carpeta fija del
servidor — por default `<carpeta de la app>/certs/` (configurable con la
variable de entorno `CERTS_BASE_DIR` si conviene que el certificado viva en
otro lado, ej. fuera del árbol de la app). Ahí es donde hay que copiar el
`.pfx` real antes de poder encontrarlo con el buscador — no sube archivos,
solo lista lo que ya está copiado en el servidor. `certs/` está en
`.gitignore`: es material criptográfico real, nunca se versiona.

`GET /api/certs-browse?path=<relativa>` (mismo permiso que Parametría —
`admin` únicamente) devuelve `{ basePath, currentPath, currentFullPath,
entries: [{ name, isDirectory }] }` de la carpeta pedida. Nunca puede listar
nada fuera de la carpeta base: la ruta pedida se resuelve primero
(`path.resolve`/`GetFullPath`) y se descarta cualquier resultado que no
quede contenido en la base — un `path` con `../` o una ruta absoluta no
"escapa" por el texto que manda el cliente, se valida comparando rutas ya
resueltas en el servidor.

### Parametrizar cómo se obtiene el token OAuth2

Por default (sin agregar nada más al perfil), la obtención de token hace
exactamente lo que necesita el core **IBS**: `POST {tokenUrl}` con body
`grant_type=client_credentials&client_id={clientId}&client_secret={clientSecret}`
(form-urlencoded), lee `access_token`/`expires_in` del root de la respuesta, y
aplica el token como `Authorization: Bearer <token>` en cada request. Para un
banco distinto que necesite otro formato, un perfil puede agregar cualquiera
de estos campos opcionales (todos con ese mismo default si se omiten):

| Campo | Default | Para qué sirve |
|---|---|---|
| `tokenMethod` | `"POST"` | Método HTTP del token request. |
| `tokenParams` | `{ "grant_type": "client_credentials", "client_id": "{{clientId}}", "client_secret": "{{clientSecret}}" }` | Los campos que se mandan en el body del token request. Se puede agregar/renombrar campos (ej. `"scope"`) o cambiar los nombres si el banco espera otros. Los valores admiten `{{clientId}}`/`{{clientSecret}}`. |
| `tokenBodyContentType` | `"application/x-www-form-urlencoded"` | Formato del body de `tokenParams`. También acepta `"application/json"` (manda un objeto JSON con esos mismos campos). |
| `tokenHeaders` | *(ninguno)* | Headers extra para el token request (ej. si el banco pide una API key también en el pedido de token). Admite `{{clientId}}`/`{{clientSecret}}`. |
| `tokenAccessTokenPath` | `"access_token"` | Path (notación de puntos, como en `extractVariables`) al valor del token dentro de la respuesta. |
| `tokenExpiresInPath` | `"expires_in"` | Path al TTL en segundos dentro de la respuesta. |
| `tokenAuthHeaderName` | `"Authorization"` | Nombre del header con el que se manda el token en los requests posteriores. |
| `tokenAuthHeaderFormat` | `"Bearer {{token}}"` | Formato del valor de ese header; admite `{{token}}`. |

Ejemplo de perfil para un banco hipotético que devuelve `{"data":{"token":"...","ttlSeconds":600}}`
y espera el token en un header `X-Access-Token` sin el prefijo `Bearer`:

```json
{
  "name": "OtroBanco",
  "baseUrl": "https://api.otrobanco.example.com",
  "authType": "OAuth2ClientCredentials",
  "tokenUrl": "https://api.otrobanco.example.com/oauth/token",
  "clientId": "...",
  "clientSecret": "...",
  "tokenAccessTokenPath": "data.token",
  "tokenExpiresInPath": "data.ttlSeconds",
  "tokenAuthHeaderName": "X-Access-Token",
  "tokenAuthHeaderFormat": "{{token}}"
}
```

### Probar la obtención del token sin ejecutar un flow

Con un perfil de tipo `OAuth2ClientCredentials` seleccionado, el botón
**"Probar token"** (al lado del selector de perfil) llama solo al paso de
obtención del token — ignora cualquier token cacheado, pide uno nuevo, y
muestra si funcionó (con un preview parcial del token y cuándo vence) o el
error exacto devuelto por el banco, sin depender de que ningún otro endpoint
de negocio esté disponible. Es la forma más rápida de confirmar que
`tokenUrl`/`clientId`/`clientSecret` (y el resto de los campos de la sección
anterior, si los personalizaste) están bien configurados.

## Módulo de parametría

El botón **"Parametría..."** (al lado de "Probar token") abre un formulario
para configurar valores fijos que varios flows necesitan y que casi nunca
cambian de una ejecución a otra, agrupados por tipo de cuenta:

- **Cuenta Corriente**: código de cuenta, código de sistema, transacción de
  débito y transacción de crédito.
- **Caja de Ahorro**: código de sistema, transacción de crédito y
  transacción de débito (el código de cuenta sigue siendo manual en cada
  flow, porque cambia por operación).
- **Plazo Fijo**: código de producto, código de movimiento.
- **Conexión Sybase**: connection string, usuario y contraseña — ver
  "Conexión a una base Sybase (para steps SQL)" más abajo. A diferencia de
  las demás categorías, esto no es un conjunto de variables `{{...}}` para
  usar en cualquier flow: solo lo usan internamente los steps de tipo
  `"type": "sql"`.
- **Consulta CBU (Transferencia DEBIN - File)**: URL base de QNet (la
  billetera) que usa el step "Consultar CBU destino" para validar, antes de
  transferir, que el titular real del CBU destino coincida con el CUIT
  destino de la fila. Si queda vacía, se usa un default fijo (la URL que
  tenía hardcodeada antes de que esto fuera configurable).
- **Límite diario de transferencias (Transferencia DEBIN - File)**: cuatro
  campos — moneda (ARS/USD) × destinatario (mismo CUIT/terceros) — monto
  máximo que un mismo CUIT origen (debitoCuit) puede transferir por día en
  esa combinación, totalmente independiente de las otras tres. Vacío = sin
  límite para esa combinación (no bloquea nada). Ver "Límite diario por
  CUIT origen, moneda y destinatario" en "Flow 'Transferencia DEBIN - File'"
  más abajo para el detalle completo.
- **Calendario de feriados bancarios**: un texto con un feriado por línea (o
  separados por coma), como `2026-11-06` o `06/11/2026`. IBS pasa los
  movimientos de los fines de semana y feriados al próximo día hábil; la
  conciliación de transferencias con IBS lo usa para calcular en qué fecha
  tiene que estar cada débito. Los sábados y domingos ya se toman como no
  hábiles: solo se cargan feriados y días de cierre. Las fechas que no se
  reconocen se ignoran (y la conciliación lo avisa). Columna
  `calendario_feriados` de `parametria` (ver `deploy/mariadb-schema.sql`):
  mientras no se corra esa migración, el resto de la Parametría se sigue
  guardando pero la lista de feriados no.

Se guardan en la tabla `parametria` de MariaDB (fila singleton, ver "Base de
datos (MariaDB)") — la contraseña de Sybase se guarda cifrada (ver "Campos
cifrados").

Dentro de un flow, estos valores están disponibles como variables de sistema
con nombre fijo (no hace falta declararlos como inputs):

- `{{ctaCteCodigoCuenta}}`, `{{ctaCteCodigoSistema}}`, `{{ctaCteTransaccionDebito}}`,
  `{{ctaCteTransaccionCredito}}`
- `{{cajaAhorroCodigoSistema}}`, `{{cajaAhorroTransaccionCredito}}`,
  `{{cajaAhorroTransaccionDebito}}`
- `{{plazoFijoCodigoProducto}}`, `{{plazoFijoCodigoMovimiento}}`
- `{{consultaCbuBaseUrl}}` (sin barra final, aunque se haya guardado con una)

"Transferencia DEBIN" (ver más abajo) tiene una sola categoría acá (el
límite diario, arriba): el resto de sus campos, incluida la cuenta de
débito (origen), son inputs del formulario.

`renglon1` existió acá para Cuenta Corriente y Caja de Ahorro, pero se sacó:
"Alta de Plazo Fijos - File" arma esos `Renglon1`/`Renglon2`/`Renglon3`
directamente en su propio `bodyTemplate` (fijos o por fila, según el paso —
ver "Flow 'Alta de Plazo Fijos - File'" más abajo), no desde Parametría.
Si necesitás otra combinación de campos parametrizados, agregá una nueva
columna a la tabla `parametria` (`deploy/mariadb-schema.sql`), al mapeo de
fila en `parametriaStore.js`/`ParametriaStore.psm1` y a
`getParametriaVariables`/`Get-ParametriaVariables` en
`flowEngine.js`/`FlowEngine.psm1` (para exponerla como variable `{{...}}`)
— en los dos backends, para que queden en sincronía.

### Conexión a una base Sybase (para steps SQL)

En el diálogo de Parametría, la sección **"Conexión Sybase"** tiene tres
campos:

- **Connection string**: el connection string ODBC completo, con
  `{{usuario}}`/`{{password}}` como placeholders en vez de las credenciales
  reales — ej. `Driver={Adaptive Server Enterprise};NetworkAddress=Aconquija4.bv.voii.com.ar,5000;Database=Banksys;Uid={{usuario}};Pwd={{password}}`.
  El nombre exacto del driver (`Adaptive Server Enterprise`, `SYBASE ASE ODBC Driver`, etc.) depende de qué driver ODBC tengas instalado — la app no
  asume ninguno en particular ni instala nada, solo arma el string que le
  vas a pasar a `System.Data.Odbc.OdbcConnection`. El driver SAP/Sybase ASE
  usa `NetworkAddress=host,puerto` (una sola clave, separada por coma) para
  indicar a qué servidor conectarse — **no** `Server=host;Port=puerto` como
  claves separadas; con esas dos claves el driver las ignora silenciosamente
  y falla con un error como `There is no server listening at :5000` (host
  vacío, antes de los dos puntos).
- **Usuario** y **Contraseña**: se sustituyen en el connection string. La
  contraseña **nunca vuelve al navegador** en el `GET /api/parametria` (el
  campo siempre aparece vacío al abrir el diálogo) y, si la dejás vacía al
  guardar, se conserva la que ya estaba — mismo criterio que
  `clientSecret`/`apiKeyOrToken` en los perfiles.

Botón **"Probar conexión"**: abre la conexión ODBC con los valores del
formulario (usando la contraseña ya guardada si la dejaste en blanco) y
avisa si conectó o el error exacto, sin ejecutar ninguna consulta.

**Requisito:** la máquina donde corre `server.ps1` tiene que tener ya
instalado un driver ODBC de Sybase/SAP ASE (por ejemplo, el que trae Sybase
Open Client, PowerBuilder, o el cliente del banco) — esta app no instala,
descarga ni empaqueta ningún driver, solo lo usa si ya está.

### Steps de tipo SQL (consultas contra Sybase)

Un step de un flow puede declarar `"type": "sql"` en vez de hacer un
request HTTP. En ese caso no usa `method`/`pathTemplate`/`headers`/
`bodyTemplate` — solo `query`:

```json
{
  "name": "Consultar saldo en Sybase",
  "type": "sql",
  "query": "SELECT saldo FROM cuentas WHERE numeroCuenta = {{numeroCuenta}}",
  "extractVariables": { "saldo": "rows[0].saldo" },
  "expectedStatusCode": 200
}
```

- `query` admite los mismos placeholders `{{variable}}` que `pathTemplate`/
  `bodyTemplate` (inputs del usuario, parametría, variables extraídas en
  pasos previos, `{{nowDate}}`/etc.).
- La conexión se abre con el connection string + usuario + contraseña
  configurados en Parametría (ver arriba) — no hace falta declararlos en el
  flow.
- El resultado de la consulta se envuelve como `{ "rows": [ {columna: valor, ...}, ... ] }` y `extractVariables` funciona exactamente igual que en un
  step HTTP (notación de puntos con índice de array, ej. `"rows[0].saldo"`
  o `"rows[2].numeroCuenta"`).
- `expectedStatusCode` no aplica a un step SQL (no hay HTTP status): el
  step se marca en error solo si la conexión o la consulta tiran una
  excepción (ODBC no disponible, SQL inválido, etc.), no por la cantidad de
  filas devueltas.
- Se loguea en el mismo archivo bajo `logs/http/` que el resto de los steps
  de esa corrida, igual que un step HTTP (mismo formato
  `>>> REQUEST`/`<<< RESPONSE`), con el connection string logueado con la
  contraseña como `***REDACTED***` (nunca en texto plano).
- `requireVariables` (opcional, array de nombres): después de aplicar
  `extractVariables`, el step SQL falla explícitamente (con un mensaje
  claro) si alguna de esas variables no quedó seteada — por ejemplo, porque
  la columna vino `NULL`. Sin esto, una variable no encontrada simplemente
  no pisa nada y el flow sigue de largo: un step **posterior** que la
  necesite recién fallaría ahí (y solo si el placeholder `{{...}}` sin
  reemplazar termina rompiendo el JSON — no siempre pasa, ej. dentro de un
  campo entre comillas queda como string "raro" pero sigue siendo JSON
  válido). Útil cuando un step **anterior** en la misma cadena no depende de
  esa variable y se ejecutaría igual sin ella — por ejemplo, un débito que
  no debería dispararse si un step SQL previo no encontró a qué cuenta
  acreditar después. Ningún flow lo usa hoy ("Alta de Plazo Fijos - File"
  resuelve ese mismo caso distinto, sin step SQL propio — ver más abajo),
  pero queda disponible para el que lo necesite.

**Riesgo de inyección SQL:** `query` se arma con el mismo mecanismo de
reemplazo de texto plano que usan `pathTemplate`/`bodyTemplate` — no
escapa comillas ni nada por el estilo. Un valor con una comilla simple
puede romper la consulta, y si alguna vez un input viniera de una fuente no
confiable, esto habilita inyección SQL. Pensado para los mismos inputs
manuales/de parametría, ya confiables, que usa el resto de la app — no para
pasar datos externos sin validar.

## Cómo definir un flow nuevo

Cada archivo en `Flows/*.json` sigue esta forma (idéntica a la que ya tenían
los flows de ejemplo):

```json
{
  "name": "Nombre visible",
  "description": "Qué hace este flow",
  "inputs": [
    { "variableName": "accountNumber", "label": "Número de cuenta", "defaultValue": "", "secret": false }
  ],
  "steps": [
    {
      "name": "Nombre del paso",
      "method": "GET",
      "pathTemplate": "/accounts/{{accountNumber}}/balance",
      "headers": { "Accept": "application/json" },
      "bodyTemplate": null,
      "bodyContentType": "application/json",
      "extractVariables": { "balance": "data.balance" },
      "expectedStatusCode": 200
    }
  ]
}
```

- `pathTemplate`, `bodyTemplate` y los valores de `headers` admiten
  placeholders `{{variable}}` que se resuelven con los inputs del usuario o
  con variables extraídas en pasos previos.
- `bodyContentType` es opcional (default `"application/json"`); usalo para
  endpoints que esperan `application/x-www-form-urlencoded` u otro formato.
- `omitIfNull` (opcional, array de nombres de campo, solo con
  `bodyContentType` JSON): para un campo opcional que el banco espera que
  directamente **no aparezca** en el JSON en vez de ir vacío o en `null`.
  Armá el `bodyTemplate` con el placeholder sin comillas (ej.
  `"codigoCuenta": {{cuecodSistema4}}`) y que la variable, cuando no
  corresponda, resuelva al literal JSON `null` (no a texto vacío ni a un
  `{{...}}` sin reemplazar, que rompería el JSON) — con `omitIfNull:
  ["codigoCuenta"]` en el step, esa clave se borra del body antes de
  mandarlo si terminó en `null`. Ver "Alta de Plazo Fijos - File" más
  abajo para un ejemplo real (`codigoCuenta` de la cuenta de Plazo Fijo,
  opcional para el banco).
- `extractVariables` mapea `nombreDeVariable -> path` dentro del JSON de
  respuesta (notación de puntos, con índices de array opcionales, ej.
  `"items[0].id"`). El valor extraído queda disponible para los pasos
  siguientes del mismo flow.
- Si la respuesta HTTP no coincide con `expectedStatusCode` (default `200`),
  el flow se detiene y el paso queda marcado como error.
- Los cambios en `Flows/` se leen del disco en cada request a `/api/flows` —
  solo hace falta recargar la página del navegador, no reiniciar el servidor.
- Ningún step con `method` `GET`/`HEAD` debe llevar `bodyTemplate` — el motor
  lo ignora si lo definís (ver "Limitaciones conocidas").
- Un flow con `"enabled": false` en el JSON se ignora por completo: no
  aparece en la lista de la UI ni se puede ejecutar (ni por nombre desde
  `/api/run`). Útil para dejar en el repo un flow de ejemplo o en desuso sin
  que aparezca como opción activa ni se pueda disparar por accidente. Sin ese
  campo (o con `true`), el flow está activo — es el comportamiento de
  siempre. Ninguno de los dos flows que quedan hoy lo usa.
- `"hidden": true` es distinto: saca al flow de la lista que muestra la UI
  (`GET /api/flows`, filtrado en `server.ps1`), pero lo sigue dejando
  ejecutable por nombre vía `/api/run` (`Get-Flows` no lo filtra ahí) — para
  una dependencia interna que otro flow llama por atrás y que no tiene
  sentido que alguien elija a mano. Es el caso de
  `Flows/recupera-cuentas-sql.json` (ver "Flow 'Recupera cuentas (SQL)'" más
  abajo): existe, se puede ejecutar, pero no aparece en la lista de la UI.
- `"baseUrlField"` y `"authOverride"` (opcionales) — para un flow que le
  pega a un servidor distinto del resto usando el mismo perfil, en vez de un
  perfil aparte por servidor. Ver "Un perfil, más de un servidor
  (`novaBaseUrl`)" más arriba.

### Flows que cargan sus inputs desde un archivo CSV (carga masiva)

Un flow pensado para tipear a mano puede tener una versión "Files" que, en
vez de mostrar un formulario, pide un archivo `.csv` y ejecuta el flow una
vez por cada fila (ej. `Flows/plazo-fijo-cocos-files-sql.json`). Para esto:

```json
{
  "name": "Nombre visible Files",
  "inputMode": "csv",
  "inputs": [ /* mismo array que el flow original, en el orden que van las columnas */ ],
  "steps": [ /* idénticos al flow original */ ]
}
```

- `"inputMode": "csv"` es lo único que cambia respecto de un flow normal —
  hace que la UI muestre una zona de archivo (con drag & drop, además del
  selector de siempre) en vez del formulario.
- El CSV **lleva una fila de encabezado** (nombres de columna) como
  primera línea del archivo — `runFlowFromCsv` la descarta sin mirarla
  (no valida que los nombres coincidan con nada) antes de procesar
  cualquier fila. A partir de la segunda línea, la columna 1 de cada fila
  es el primer elemento de `inputs`, la columna 2 el segundo, y así — el
  mismo orden en que están declarados en `inputs`. Los valores no
  necesitan comillas salvo que el campo tenga una coma (ver más abajo).
- Cada fila se ejecuta como una corrida independiente del flow completo (los
  mismos pasos, en el mismo orden, con la misma lógica de "si un paso falla
  no se ejecutan los siguientes de esa fila"). El motor de ejecución
  (`Invoke-Flow`) es el mismo que usa cualquier otro flow — no hay un
  endpoint de "batch" separado — así que si una fila falla, se sigue
  procesando el resto.
- A diferencia de un flow normal, para `inputMode: "csv"` **no se muestra la
  tabla de log paso a paso** en pantalla (quedaría enorme con muchas filas) —
  solo el resumen ok/error por paso (ver más abajo). El detalle completo de
  cada request/response de cada fila sigue quedando, igual que siempre, en
  `logs/http/` — pero todas las filas de un mismo archivo CSV comparten un
  solo archivo de log (un archivo subido = una corrida de flow = un
  archivo de log, sin importar cuántas filas tenga; ver "Logs en disco").
- Si `Importe` (u otro campo numérico) viene de un CSV separado por comas,
  los decimales tienen que ir con punto (`1500.50`), no con coma, porque la
  coma es el separador de columnas.
- El parser de CSV de la UI (`parseCsvLine` en `wwwroot/app.js`) respeta
  comillas envolventes tipo `"texto"` (las que agrega Excel al exportar):
  un campo entrecomillado **sí** puede contener comas sin que corten la
  columna — necesario para `Apellido y Nombre` en formato
  `"APELLIDO, Nombre"`, el más común en Argentina. Una comilla doble `""`
  dentro de un campo entrecomillado es una comilla literal (misma regla que
  usa Excel).
- Mientras procesa el CSV (y al terminar), la UI muestra un resumen con el
  **total de registros** y, por cada paso del flow (ej. Débito en Cuenta
  Corriente, Crédito en Caja de Ahorro, Alta de Plazo Fijo), cuántas filas lo
  completaron bien (en verde) y cuántas no (en rojo). Un paso cuenta como "no"
  tanto si ese paso específico falló como si no llegó a ejecutarse (porque un
  paso anterior de la misma fila falló, la fila tenía mal la cantidad de
  columnas, o hubo un error de red antes de tener respuesta) — así el total
  ok+error de cada paso siempre coincide con la cantidad de filas procesadas
  hasta ese momento.
- Al terminar de procesar todas las filas, la UI guarda automáticamente en
  el servidor (carpeta `files/`, ver "Archivos de salida (`files/`)" más
  abajo) hasta dos `.csv`: uno con una fila por cada fila del archivo de
  entrada (se haya completado o no) y otro solo con las que fallaron.

### Archivos de salida (`files/`)

`wwwroot/app.js` (`saveOutputFiles`) arma, al terminar de procesar un flow
CSV, hasta tres archivos y los manda a `POST /api/save-output`
(`server.ps1`), que los escribe en `<carpeta de la app>/files/` (se crea
sola si no existe; **no se versiona**, está en `.gitignore`, porque va a
tener datos bancarios reales). Todos comparten el mismo timestamp
(`yyyyMMddHHmmss`, generado una sola vez al terminar el lote), para que se
identifiquen como del mismo archivo procesado. Solo dos flows CSV generan
estos archivos hoy — "Alta de Plazo Fijos - File" (`pfout-`/`pfouterror-`)
y "Transferencia DEBIN - File" (`dbnouterror-`/`dbnconsulta-`) —
y, como cada corrida es de un solo flow, nunca se mezclan entre sí:

- **`pfout-<timestamp>.csv`** — **una fila por cada fila del CSV de
  origen**, se haya completado o no, con columna `realizado` (`s`/`n`) al
  final para distinguir cuál es cuál sin tener que cruzar con
  `pfouterror-...`:
  - `realizado = "s"`: el último paso del flow (la alta del plazo fijo)
    completó con éxito. Una fila por cada plazo fijo dado de alta (no una
    fila por cada item que devuelve la API) — la respuesta trae un array
    `output` con 2 items (función 1 = capital, función 3 = interés) que
    comparten `operacion`/`vencimiento`/`tem`/`tna`/`importeNeto`, unificados
    acá en una sola fila; `montoCapital`/`montoInteres` salen de esos dos
    items, y `otros` lista cualquier item con una función distinta de 1 o 3
    (si el banco agrega otro concepto en el futuro, no se pierde en
    silencio, en vez de tener columna propia).
  - `realizado = "n"`: la fila falló (columnas de más/menos, cuenta no
    encontrada, duplicado bloqueado, o cualquier paso del banco en error —
    mismo criterio que decide si entra a `pfouterror-...`, ver más abajo).
    `operacion`/`vencimiento`/`tem`/`tna`/`importeNeto`/`montoCapital`/
    `montoInteres`/`otros` quedan vacíos: nunca se llegó a dar de alta nada.
  - En los dos casos, `numeroComprobante`/`cuit`/`apellidoNombre` salen de
    la fila de entrada (columnas 5, 1 y 2 del CSV de origen) e `idMensaje`
    es el mismo valor generado para esa fila (ver `{{idMensajeGenerado}}`).
    **Con encabezado.** Asume que el último step del flow es el que da de
    alta el plazo fijo y devuelve ese formato — no es genérico para
    cualquier otro flow CSV que se agregue en el futuro.
- **`pfouterror-<timestamp>.csv`** — una fila por cada fila del CSV de
  origen que **no** terminó de darse de alta (columnas de más/menos, cuenta
  no encontrada en Sybase, operación bloqueada por duplicada — ver más
  abajo —, o cualquier paso del banco en error), con la fila **tal cual
  vino en el archivo de entrada** (mismas columnas, mismo orden) más el
  `IdMensaje` generado para esa fila y, al final, el mensaje de error de
  esa fila (el mismo texto que `errorMessage` del primer step que falló —
  ej. "Se esperaba HTTP 200 y se recibió HTTP 400.", o el motivo de una
  validación que nunca llegó a llamar a ningún endpoint, como una cuenta no
  encontrada). Sin esta columna no quedaba registrado en ningún lado por
  qué falló una fila así: un flow CSV no muestra la tabla de log en
  pantalla (solo el conteo ok/error por paso), y si la fila nunca llegó a
  mandar un request no hay tampoco nada que loguear en `logs/http/`.
  **Sin encabezado**, igual que el archivo de entrada (salvo por las 2
  columnas agregadas al final) — pensado para poder inspeccionar o volver a
  subir las filas que fallaron (sacando esas 2 columnas antes de resubir).
- **`dbnouterror-<timestamp>.csv`** (solo "Transferencia DEBIN - File") —
  mismo formato que `pfouterror-...` (fila de entrada tal cual + IdMensaje +
  mensaje de error, sin encabezado), para las filas que fallaron.
- **`dbnconsulta-<timestamp>.csv`** (solo "Transferencia DEBIN - File") —
  una fila por cada transferencia consultada (`realizado = "s"`, con el
  resultado de `GET /api/debin/cuenta/consultar/{id}`), MÁS una fila por
  cada fila que falló puntualmente por un motivo de rechazo que el flow
  sabe nombrar (CUIT destino que no coincide con el titular real del CBU,
  o un rechazo de negocio de Nova-Link como "ERROR GENERAL GARANTIAS",
  "No existe saldo para efectuar el debito" (ambos en
  `descripcionRespuesta`), o "EL BANCO DEBITO NO POSEE GARANTIAS
  SUFICIENTES", "CBU DESTINO Y ORIGEN IDENTICOS", "Cuenta No Existente",
  "Cuenta CA Sin Fondos", "OPERACION RECHAZADA - PSP CREDITO", "ERROR
  CUENTA VIRTUAL DEL VENDEDOR", "NO EXISTE EL CBU VENDEDOR" o "MONEDA DEL
  VENDEDOR DIFERENTE A LA REQUERIDA" (estos 8 en el campo `mensaje` de
  nivel superior de la respuesta — por eso `extractVariables` también lo
  extrae aparte) — ver `failIfEquals` en
  `Flows/transferencia-debin-files.json`), con un formato fijo para esas
  (`compradorCuentaCbu` = CBU origen, `estadoCodigo` = `"Error"`,
  `estadoDescripcion` = el motivo) — ver "Flow 'Transferencia DEBIN -
  File'" más abajo para el detalle completo de columnas. **Con
  encabezado.** Si ninguna fila llegó a transferirse ni disparó uno de esos
  motivos, no se genera. "Transferencia DEBIN - File" ya NO genera su
  propio `dbnout-...csv`: con `dbnouterror-...` y `dbnconsulta-...` alcanza
  para ver qué pasó con cada fila del archivo.

El contenido de `dbnconsulta-...` además queda registrado en MariaDB
(tabla `dbn_consulta`, ver "Base de datos (MariaDB)") con quién ejecutó la
carga y cuándo — el `.csv` en `files/` se sigue generando igual. Cada fila
se graba en la base apenas se transfiere o se rechaza (no recién al
guardar el `.csv`), y `dbn_consulta` es además el registro antiduplicado
de transferencias y la base del límite diario — ver "Prevención de
operaciones duplicadas".

Si no hubo ningún plazo fijo dado de alta, no se genera `pfout-...`; si no
hubo ninguna fila fallada, no se genera `pfouterror-.../dbnouterror-...`.
`POST /api/save-output` valida que `prefix`
(`pfout-`/`pfouterror-`/`dbnouterror-`/`dbnconsulta-`) y
`timestamp` tengan un formato estricto (`[a-zA-Z0-9-]` y 14 dígitos,
respectivamente) antes de armar el nombre de archivo — es la única defensa
contra path traversal en un endpoint que escribe a disco a partir de un
valor que arma el cliente.

Además de guardarse en `files/`, cada archivo se descarga automáticamente
al navegador apenas se guarda (`downloadTextFile`, mismo mecanismo Blob +
`<a download>` que ya usaba "Guardar log..."), sin esperar a que el usuario
lo pida.

**Panel "Archivos de salida..."** (botón en la barra superior, visible para
cualquier usuario logueado): lista todo lo que hay guardado en `files/` que
matchee el patrón
`(pfout|pfouterror|dbnout|dbnouterror|dbnconsulta)-<14 dígitos>.csv` —
nombre, tipo ("Detalle de Plazos Fijos" para `pfout-...`, "Detalle de
Transferencias DEBIN" para `dbnout-...`, "Consulta de estado DEBIN" para
`dbnconsulta-...`, "Filas con error" para `pfouterror-.../dbnouterror-...`),
fecha y tamaño, más recientes primero — y permite volver a descargar
cualquiera (incluidos los de detalle/consulta, no solo los de error), útil
si se cerró el navegador antes de que la descarga automática terminara o si
hace falta recuperar el de una corrida anterior. Tiene
filtro por rango de fechas (Desde/Hasta, ambos límites inclusive,
comparados contra la fecha de modificación del archivo en hora local) —
se aplica en el cliente sobre la misma lista que ya trajo `/api/output-files`,
sin volver a pedirle nada al servidor. Dos rutas nuevas, implementadas
igual en los dos backends:

- `GET /api/output-files` — devuelve `[{ name, size, mtime }, ...]`.
- `GET /api/output-files/content?name=<archivo>` — devuelve `{ name,
  content }` con el contenido completo del archivo (el cliente arma el
  Blob y dispara la descarga, igual que al terminar un CSV). Valida `name`
  contra el mismo patrón estricto de arriba antes de tocar el disco —
  misma defensa contra path traversal que `/api/save-output` — y además
  registra en el log de seguridad quién descargó qué archivo.

#### Conciliación diaria

Estos tres archivos de un día se bajan solo por la API (el bloque de "Archivos
de salida" que los ofrecía se quitó; las diferencias se descargan desde "Conciliación
con IBS" y "Conciliación Loop"), vía
`GET /api/conciliacion?tipo=transferencias|plazos-fijos|pagos-plazos-fijos&fecha=yyyy-MM-dd`
(devuelve `{ name, content, filas }`, igual que
`/api/output-files/content`; queda en `logs/security.log` quién lo bajó).
No se guardan en `files/`: se arman en el momento.

- **`conciliacion-transferencias-<fecha>.csv`** — todas las
  transferencias de "Transferencia DEBIN - File" del día, realizadas o no:
  las de `dbn_consulta` (por `ejecutado_en`) más las del archivo de error
  de cada corrida que nunca llegaron a `dbn_consulta` (CBU inválido, error
  de comunicación), sin repetir por `idMensaje`. Columnas: `fecha,
  idMensaje, idComprobante, idOperacion, debitoCuit, debitoCbu,
  debitoTitular, creditoCuit, creditoCbu, creditoTitular, moneda, importe,
  realizado, codigoRespuesta, descripcionRespuesta, estadoCodigo,
  estadoDescripcion, errorConsulta, motivo, usuario`. `realizado` = `SI` si
  la transferencia se envió con éxito; el resultado final de la acreditación
  está en `estadoCodigo`/`estadoDescripcion` (ej. `0600 - ACREDITADO`, o
  `0605 - ERROR BANCO CREDITO - CUENTA INEXISTENTE`). `motivo` explica por
  qué no se realizó (`realizado` = `NO`).
- **`conciliacion-plazos-fijos-<fecha>.csv`** — altas de "Alta de Plazo
  Fijos - File" del día: las exitosas de `operaciones_procesadas` (por
  `processed_at`, `realizado` = `SI`) más las fallidas del archivo de error
  de cada corrida (`realizado` = `NO`, con `motivo`; incluye las bloqueadas
  por duplicado). Columnas: `fecha, idMensaje, cuit, apellidoNombre,
  numeroComprobante, circuito, monto, plazo, cajaAhorro, operacion,
  importeNeto, tna, fechaVencimiento, realizado, motivo, usuario`. No
  incluye pagos de Plazo Fijo (ver el archivo siguiente).
- **`conciliacion-pagos-plazos-fijos-<fecha>.csv`** — pagos de "Pago de
  Plazo Fijos" del día: los marcados como pagados ese día en
  `operaciones_procesadas` (`pf_pagado_en`, `realizado` = `SI`; se marcan
  fila por fila, así que están aunque la corrida se haya cortado), más del
  archivo OK de cada corrida los de circuito 1 (`realizado` = `NO`,
  `motivo` = sin movimiento bancario) y los pagados que no estén en la base
  (pagos de antes de existir `pf_pagado_en`), más del archivo de error los
  fallidos (`realizado` = `NO`, con `motivo`). Sin repetir por `idMensaje`
  (el IdMensaje del débito/crédito del pago en el core). Columnas: `fecha,
  idMensaje, cuit, apellidoNombre, numeroComprobante, operacion, circuito,
  importe, cajaAhorro, fechaVencimiento, realizado, motivo, usuario`.
  `operacion` (número de operación del Plazo Fijo) solo viene en las filas
  que salen de la base.

Las filas fallidas salen de `files/<runId>-error.csv` de las corridas cuyo
log se modificó ese día (mismo criterio que el Dashboard), incluidas las
corridas cortadas sin resumen (se reconocen por el sufijo del runId:
`Alta-PF` / `transferencia-debin-file`). Una corrida cortada **antes** de
guardar sus archivos de salida no deja archivo de error: de esa corrida
aparecen las altas exitosas y las transferencias realizadas o rechazadas
por un motivo de negocio (se registran fila por fila, ver "Prevención de
operaciones duplicadas"), pero no las filas que fallaron por otra cosa
(CBU inválido, error de comunicación). Una transferencia de una corrida
cortada antes de consultar su estado queda con `realizado` = `SI` y
`errorConsulta` = `Consulta de estado pendiente`.

### Conciliación Loop (transferencias CA -> CC y pago de servicios contra BankService)

Panel izquierdo, grupo **Conciliaciones** → **Conciliación Loop**. Concilia las transferencias QNET de **un
día** (campo "Fecha a conciliar"; no acepta sábados, domingos ni feriados) entre los movimientos de IBS (débitos 25030 y créditos 25031 de cualquier `sistcod`), los
débitos pendientes y BankService.

**Arquitectura.** El dashboard no se conecta a IBS: `GET /api/transf-ca-cc/datos?desde=&hasta=`
(hasta exclusiva) ejecuta las dos consultas (`node/lib/transfCaCc/ibs.js`), lee
BankService **de la base** (nunca del archivo), aplica las reglas
(`node/lib/transfCaCc/conciliar.js`) y devuelve todo clasificado; el navegador filtra y
suma (`wwwroot/transf-ca-cc-calculo.js`) y dibuja (`wwwroot/transf-ca-cc.js`). Cada
consulta guarda además la **foto diaria de pendientes** (`ibs_pendientes_fotos`), porque
la consulta de pendientes solo devuelve el estado del momento.

**Débitos imputados en fechas posteriores:** para las operaciones sin débito ni pendiente
en el período se vuelve a consultar IBS por comprobante y moneda, desde la fecha de la
operación hasta mañana. Si aparece el débito, la operación cuenta como ejecutada. Esos
movimientos (débitos 25030 y créditos 25031) suman en "IBS - Transferencias Loop" en el
día de su operación, pero no mueven el corte (último día y mayor comprobante).

**Historia:** cada conciliación guarda el resultado de cada día de su período (fecha de
la operación) en `transf_ca_cc_dias`, pisando lo anterior: APPROVED, en IBS, con débito
pendiente, sin registro, por contabilizar, importes pendientes, excepciones por tipo y
semáforos. El gráfico "Operaciones por fecha" y el "Saldo de débitos pendientes por día"
leen ese historial para el período Desde - Hasta (`GET /api/transf-ca-cc/historia`), así
que se ven al abrir la pantalla, sin volver a consultar IBS.

**Exportaciones:** "Exportar CSV" baja las Excepciones a revisar que muestra la tabla
(filtros y orden), en formato Excel. "Descargar reporte PDF" (`GET /api/transf-ca-cc/reporte?dia=`)
arma en el servidor, con la última conciliación del usuario, el reporte del día filtrado
(o del período): quién, cuándo, período de IBS, corte, última carga de BankService,
SHA-256 de los datos conciliados, semáforos, indicadores, control, saldo de pendientes y
todas las excepciones. Es evidencia de auditoría: se guarda una copia en
`files/reportes-ca-cc/` y el SHA-256 del PDF queda en el log de seguridad. No usa
librerías externas (`node/lib/transfCaCc/pdf.js`).

**Días hábiles:** una operación de BankService de un sábado, domingo o feriado
(calendario de Parametría) se asigna al próximo día hábil, que es cuando la imputa IBS;
la excepción indica el día real. Los campos de fecha no aceptan días no hábiles.

**Pares de movimientos:** además de 25030/25031 (Transferencias Loop) se concilian las
transacciones de Pago de Servicios, 25032 (débito) / 25033 (crédito), en su propia sección, con los mismos
indicadores, colores, semáforo y excepciones (con el par entre paréntesis). Cada operación
de BankService va con el par que tiene su comprobante en IBS o en débitos pendientes; si no
tiene ninguno, con 25030/25031. Los pares se configuran en `node/lib/transfCaCc/config.js`
(`grupos`). La historia del gráfico guarda solo el par 25030/25031.

**Carga de BankService** (`POST /api/transf-ca-cc/bankservice`, historial en
`GET /api/transf-ca-cc/cargas`): valida el encabezado; UTF-8, CRLF/LF, comillas y "—";
rechaza fila por fila con motivo (estado, moneda, monto, fechas, CBU de 22 dígitos con
los dígitos 9-10 de la moneda); SHA-256 del archivo ("archivo ya cargado"); una
transacción por archivo; UPSERT por comprobante solo si cambió; un estado final nunca
vuelve atrás (conflicto informado); auditoría de cada cambio de estado
(`bankservice_auditoria`) y registro de cada carga (`bankservice_cargas`). Solo se guarda
comprobante, moneda, cuenta, CUIT del titular, monto, estado, fechas y error (sin nombres ni CBU). Excepciones a revisar muestra el CUIT; si un CSV ya estaba cargado, volver a cargarlo completa el CUIT que falte.

**Reglas** (configurables en `node/lib/transfCaCc/config.js`, incluidos los usuarios de
proceso 123123123 y 36077255): APPROVED ejecutada en IBS (valida importe, moneda y
cuenta), con débito pendiente (del último día o anterior; importe distinto es
excepción), sin registro (excepción si su comprobante es menor al mayor comprobante de
IBS o su fecha es anterior al último día de IBS) o pendiente de contabilizar; más las
excepciones de más de un débito, débito sin operación, débito de FAILED/sin ejecutar,
pendiente ya debitado, pendiente sin operación APPROVED, crédito 25031 relevante, débito
manual y transfer sin ejecutar. Los movimientos de 1 centavo sin operación en
BankService (Activar Cuentas) se informan aparte y no cuentan como transferencias.

**Sin servidor** (ejemplo de cómo se alimenta el dashboard):

```bash
node scripts/transf-ca-cc.js --ibs movimientos.csv --pendientes pendientes.csv \
  --bankservice Movimientos_BankService-102026.csv --bankservice Movimientos_BankService-112026.csv \
  --salida datos.json
```

Los CSV de IBS llevan exactamente las columnas de cada consulta; imprime el control
(APPROVED = ejecutadas + pendientes + sin registro + por contabilizar), las excepciones
por tipo y el saldo de pendientes por día, y deja el JSON que consume el dashboard.

### Conciliación FX (compra y venta de dólares contra BankService)

Panel izquierdo, grupo **Conciliaciones** → **Conciliación FX**. Concilia las órdenes de FX de BankService
(`fx-orders-settlement-*.csv`) de **un día hábil** (por defecto, el anterior a hoy)
contra los movimientos 25001 a 25012 de IBS y los débitos pendientes.

- **Carga**: el CSV se sube desde la pantalla. El navegador manda solo las columnas
  que usa la conciliación (id, status, side, importes, receiptNumber, fechas, CUIT y
  nombre del cliente, que se muestra en las excepciones). Se guarda en MariaDB (`fx_ordenes`, con `fx_cargas` y
  `fx_auditoria`): un archivo ya cargado (mismo SHA-256) no se procesa de nuevo, se
  actualiza por id de orden solo si cambió y un estado final (COMPLETED / FAILED)
  nunca cambia.
- **Reglas** (`node/lib/fx/conciliar.js`): BankService manda. Cada orden COMPLETED
  tiene que tener en IBS sus 6 movimientos con comprobante = receiptNumber:
  compra de USD (BUY) 25001 a 25006 y venta (SELL) 25007 a 25012; los de pesos por
  el importe en pesos y los de dólares por el importe en dólares. Lo que falta y está
  en débitos pendientes es amarillo; lo que falta sin pendiente, un duplicado, un
  importe distinto, un movimiento sin orden o una orden FAILED / en revisión con
  movimientos es rojo. Si a una orden le falta algún movimiento se busca en IBS
  hasta hoy (imputado en una fecha posterior) y se suma en el día de la orden.
  La fecha de la orden es su `settlementDate` (lo de un sábado, domingo o feriado
  va al próximo día hábil).
- **Pantalla**: una sección por operación (compra / venta) con su semáforo,
  importes en pesos y dólares, tipo de cambio promedio, un indicador por movimiento
  (verde si coincide con BankService, amarillo si la diferencia son pendientes, rojo
  si no), órdenes completas / con débito pendiente / con faltantes, débitos
  pendientes y movimientos manuales; el historial de días conciliados (`fx_dias`)
  con los gráficos de órdenes e importe por fecha y el saldo de pendientes; y las
  excepciones (filtro por tipo y operación, CSV y reporte PDF con SHA-256, copia en
  `files/reportes-fx/`).
- **Débitos y créditos 25034 / 25035** (cambio de moneda): sección aparte, debajo
  de compra y venta. Por cada operación tiene que haber un débito 25034 en una
  moneda y un crédito 25035 en la otra, con el mismo comprobante, en las Cajas de
  Ahorro del cliente y por el importe de la orden en cada moneda. La orden se busca
  por comprobante (receiptNumber) y, si no está, por el número de ticket
  (ticketNumber). Indicadores por movimiento y moneda, operaciones OK, con
  diferencias y sin operación en BankService.
- **API**: `POST /api/fx/bankservice`, `GET /api/fx/cargas`, `GET /api/fx/datos`,
  `GET /api/fx/historia`, `GET /api/fx/reporte`.

### Conciliación con IBS (altas y pagos de Plazo Fijo, transferencias DEBIN)

Panel **"Conciliación con IBS"** (menú): se elige **qué conciliar** (altas o
pagos de Plazo Fijo, o transferencias DEBIN — ver más abajo), la fecha y hay dos formas
de traer los movimientos de IBS de ese día:

- **"Conciliar contra IBS"** (la normal): el servidor los consulta directo
  en Sybase con la conexión de Parametría (`buildIbsAltasPfQuery` en
  `node/lib/conciliacionIbs.js`: `tgl_movimientos` + `tgl_movimientos_aper`,
  `concod = ' '` para dejar afuera los contra-asientos, `movcod` 25020/25021
  y 152 solo de `sistcod = 5`). Si no se puede consultar Sybase, devuelve
  el error (502) sin conciliar nada.
- **"Conciliar con archivo"**: se sube un extracto CSV con encabezado
  `sistcod,moncod,cuecod,Fecha_Mov,comnro,movcod,signo,accimp,Importe`
  (el mismo resultado de la query), por si Sybase no está disponible.

Los dos van a `POST /api/conciliacion/ibs` con `{ fecha, tipo }` o
`{ fecha, tipo, contenido }` (`tipo` = `altas`, `pagos` o `transferencias`; para
estas últimas también `hasta`). El servidor cruza las altas de
`operaciones_procesadas` de ese día (`processed_at`) contra esos movimientos:

- **Circuito 0:** tiene que estar el `25020` (débito en Cuenta Corriente) y
  el `25021` (crédito en Caja de Ahorro, en `caja_ahorro`) con `comnro` =
  `numero_comprobante`, y el `152` (alta del PF, en `caja_ahorro`) con
  `comnro` = `operacion`. Los tres por `monto`.
- **Circuito 1:** solo el `152`; un `25020`/`25021` de ese comprobante es
  "Movimiento de más en IBS".
- Lo que sobra del extracto es "Solo en IBS" (o "Repetido en IBS" si el
  mismo `movcod`+`comnro` está más de una vez), salvo los `152` debitados
  de una Cuenta Corriente (`sistcod` 3): ApiCore no da de alta PF así, se
  muestran aparte como "otros canales" y no cuentan como diferencia.
- Los movimientos del extracto con otra `Fecha_Mov` se ignoran (con aviso).

Muestra el estado general (concilia / hay diferencias), indicadores (altas
en ApiCore, movimientos en IBS, altas OK, altas con diferencias,
movimientos solo en IBS), totales por concepto ApiCore vs IBS (cantidad e
importe; el `152` se abre en circuito 0 y circuito 1 más el total, porque
`25020`/`25021` solo existen en el circuito 0 y por eso suman menos que el
total de altas) y la tabla de diferencias (Falta en IBS, Importe distinto, Cuenta
distinta, Movimiento de más en IBS, Solo en IBS, Repetido en IBS), con
filtro por tipo y descarga en CSV. Queda en `logs/security.log` quién
concilió, de dónde salieron los movimientos de IBS y el resultado. No guarda
nada en la base.

**Rechazados en ApiCore.** En las tres conciliaciones (altas, pagos y
transferencias) el panel lista también lo que ApiCore rechazó y que, si está
todo bien, **no figura en IBS**: las filas de los archivos de error de las
corridas del día (altas y pagos), y para transferencias las rechazadas de
`dbn_consulta` más las del archivo de error que nunca llegaron a la base (CBU
inválido, error de comunicación). Cada una se marca como "No figura ✓",
"Figura en IBS ✗" (IBS tiene sus movimientos sin revertir: es una diferencia,
tipo "Rechazada en ApiCore, con movimientos en IBS"), "Debitada y revertida"
(transferencias: IBS las debitó y las revirtió, neto cero) o "Reintentada y
realizada" (el mismo CUIT y comprobante se procesó bien después). Se agregan
los indicadores "Rechazadas en ApiCore" y "Rechazadas que figuran en IBS"; con
más de 200 se muestran las primeras, empezando por las que figuran en IBS.

Ojo: una alta que se hizo en el banco pero no quedó en
`operaciones_procesadas` (corridas cortadas antes del registro fila por
fila) aparece como "Solo en IBS".

#### Pagos de Plazo Fijo

Con "Pagos de Plazo Fijo" se concilia el flow "Pago de Plazo Fijos". La fecha
es la **fecha de proceso bancaria** (la misma con la que el flow registra el
débito y el crédito en IBS), que es igual al **vencimiento** de los plazos
fijos que se pagan ese día: por eso se parte de las operaciones de
`operaciones_procesadas` con `fecha_vencimiento` = esa fecha
(`getOperacionesPorVencimiento`), pagadas o no, y no de cuándo se pagó según
el reloj del servidor. No depende de las columnas `pf_pagado_en`/`pf_pagado_por`.

Los movimientos de IBS que se buscan salen de **Parametría** (no hay códigos
fijos): débito en la Caja de Ahorro (`cajaDeAhorro.transaccionDebito`, en
`cajaDeAhorro.codigoSistema`) y crédito en la Cuenta Corriente
(`cuentaCorriente.transaccionCredito`, en `cuentaCorriente.codigoSistema` y
`cuentaCorriente.codigoCuenta`). Si falta alguno (tienen que ser numéricos) el
panel avisa qué configurar y no concilia — también cuando se sube un archivo,
porque son los que definen qué movimientos son pagos.

- **Circuito 0 y `pf_pagado = 1`:** tienen que estar los dos movimientos con
  `comnro` = `numero_comprobante`, el débito en `caja_ahorro` y el crédito en
  la Cuenta Corriente de Parametría, por `importe_neto`. Si dos CUIT
  comparten número de comprobante se cruza primero el movimiento que coincide
  en cuenta e importe.
- **Circuito 0 y `pf_pagado = 0`:** no tendría que haber movimientos. Si hay
  ambos es "Pagado en IBS, no en ApiCore" (por ejemplo, una corrida cortada
  antes de marcar el pago); si hay solo el débito en Caja de Ahorro es "Pago
  incompleto en IBS" (a un cliente se le debitó y no se acreditó la Cuenta
  Corriente). Si no hay ninguno, no es una diferencia: se lista aparte como
  "pendiente" (venció y no se pagó).
- **Circuito 1:** ApiCore nunca lo paga; un movimiento de pago con su
  comprobante es "Movimiento de más en IBS".
- Lo que sobra en IBS con esos códigos y cuentas es "Solo en IBS" /
  "Repetido en IBS". Si esas mismas transacciones se usan para otros
  movimientos que no son de este flow, van a aparecer acá.

**Crédito de vencimiento (movcod 1200).** Además del débito/crédito del pago,
IBS acredita en la Caja de Ahorro el capital + interés de cada plazo fijo que
vence (movimiento `1200`, `sistcod` de la Caja de Ahorro, `comnro` = número de
operación del PF). Si el extracto incluye movimientos 1200 (la consulta directa
a Sybase los trae siempre), se verifica para **todos** los PF de ApiCore que
vencían (circuito 0 y 1, pagados o no): "Vencimiento sin acreditar en IBS",
"Cuenta de vencimiento distinta" (no se acreditó en `caja_ahorro`) e "Importe
de vencimiento distinto". Un PF solo cuenta como conciliado si además está
bien su 1200. Los 1200 de operaciones que no son de ApiCore (otros canales)
no son diferencia: se informan como "otros vencimientos" y suman en el total.
Si el extracto no trae ningún 1200 (formato anterior), esta verificación se
omite.

Se muestran indicadores (PF que vencían, pagados en ApiCore, conciliados,
con diferencias, pagados en IBS sin marcar, solo en IBS, pendientes), totales
ApiCore vs IBS de los movimientos (incluida la fila de créditos de
vencimiento), la tabla de diferencias con filtro y descarga en CSV, y los
pendientes.

#### Transferencias DEBIN

Con "Transferencias DEBIN" se concilia "Transferencia DEBIN - File" para un
**rango de fechas** (Desde/Hasta, hasta 31 días; sin Hasta es un solo día),
porque el débito en IBS no cae el día de la transferencia: los fines de semana
y feriados pasan al próximo día hábil. El período de IBS va desde "Desde"
hasta el próximo día hábil de "Hasta" (calendario de Parametría) — ver
`buildIbsTransferenciasQuery` en `node/lib/conciliacionIbs.js`.

Cada transferencia **realizada** de ApiCore (`dbn_consulta`, `realizado` = `s`,
por `ejecutado_en`) se espera en IBS como un débito en la Caja de Ahorro del
cliente (`sistcod` 5) con `comnro` = `id_comprobante`:

- **`movcod` 28600** si es a su propia cuenta (mismo CUIT de débito y crédito)
  y **28601** si es a terceros.
- Por el `importe`, en la moneda (`moncod` 0 = pesos / `32`, 2 = dólares /
  `840`) y en la cuenta que sale del CBU de débito: 11 dígitos desde la
  posición 11 del CBU, sin ceros a la izquierda (`cuentaDesdeCbu`).
- El otro sistema también **debita y revierte** las rechazadas: un débito
  (`signo` -1, `concod` `M`) y su contra-asiento (`signo` +1, `concod` `C`),
  que netean cero. Por eso la query de IBS **no** filtra por `concod` y los
  "débitos vigentes" de un comprobante son los que no fueron revertidos
  (débitos menos contra-asientos).
- La fecha esperada es el **próximo día hábil** (no sábado, domingo ni feriado
  de Parametría) desde el día de la transferencia. Si todavía no llegó esa
  fecha, la transferencia queda como **pendiente** (informativo) en vez de
  diferencia.

Diferencias que detecta:

- **Sin débito en IBS**: realizada y vencida su fecha, sin ningún débito.
- **Débito fuera de fecha**: el débito está, pero otro día que el esperado
  (si hubo un feriado, revisar que esté cargado en Parametría).
- **Enviada más de una vez**: más de un envío realizado del mismo comprobante
  (ver "Prevención de operaciones duplicadas"); además **Débitos de más / de
  menos en IBS** si la cantidad de débitos vigentes no coincide con la de
  envíos.
- **Importe distinto / Moneda distinta / Cuenta distinta / Movimiento distinto
  al esperado** (28600 vs 28601).
- **Acreditación no exitosa, sin reversa**: el estado de acreditación no es
  `ACREDITADO` (ej. `0606 - ERROR BANCO CREDITO - CUENTA NO HABILITADA`) pero
  el débito sigue vigente: hay que revertirlo. Si el débito sí se revirtió, es
  correcto y no es una diferencia.
- **Revertida en IBS estando acreditada**: el débito se revirtió pero la
  transferencia figura acreditada.
- Los **comprobantes de IBS pueden repetirse por casualidad** con los de ApiCore
  de otra fecha (otros canales usan el mismo campo `comnro`): un débito solo se
  explica con una transferencia de otra fecha, o se marca "Rechazada con débito
  en IBS", si coinciden también la moneda y el importe; si no, queda como "Solo
  en IBS" aclarando que el número coincide con una transferencia de ApiCore. Las
  filas de `dbn_consulta` de las primeras corridas (formato viejo, sin CUIT, CBU,
  importe ni `realizado`) toman esos datos de la consulta del DEBIN
  (`respuesta_json`) y cuentan como realizadas si tienen `idOperacion`.
- **Sin estado de acreditación**: la consulta de estado no devolvió nada. Se
  resuelve corriendo el flow **Consulta DEBIN** (manual, con el id de la
  operación = `idOperacion` de `dbn_consulta`): si esa operación es de una
  transferencia de ApiCore, el estado que devuelve Nova-Link se guarda en
  `dbn_consulta` (`POST /api/dbn-consulta-estado`, queda en `security.log`) y
  avisa "Estado guardado en ApiCore"; la próxima conciliación ya lo ve.
- **Rechazada con débito en IBS**: ApiCore la rechazó y IBS tiene un débito
  sin revertir.
- **Débito pendiente en IBS**: la transferencia está realizada en ApiCore, no
  tiene débito en `tgl_movimientos`, pero IBS lo tiene encolado en
  `Banksys..tgl_deb_pendientes` (por ejemplo, sin saldo): el banco acreditó sin
  haber debitado. El detalle trae el importe y el mensaje (`mentexto`) del
  pendiente. Con "Rechazada con débito pendiente en IBS" es lo mismo para una
  transferencia que ApiCore rechazó. El cruce es por comprobante (`comnro`) y,
  cuando se conoce, por la cuenta del CBU de débito. Los pendientes solo se
  consultan con "Conciliar contra IBS" (consulta directa a Sybase), no con un
  archivo; si esa consulta falla se avisa y la conciliación sigue.
- **Solo en IBS** de una transferencia que ApiCore sí hizo pero que nunca llegó a
  `dbn_consulta` (corridas viejas, quedaron solo en `files/`): se carga con
  `node scripts/import-dbn-consulta.js --apply ../files/<runId>-consulta-debin-solo.csv`
  desde `node/`. Sin `--apply` solo muestra qué cargaría. Solo inserta (un
  `idMensaje` que ya está se saltea) y toma la fecha de la transferencia del
  `idMensaje`, no la de hoy. También lee el formato viejo
  `files/dbnconsulta-<fecha>.csv` (sin CUIT, importe ni `realizado`), junto con su
  `dbnout-<mismo sello>.csv` si existe (`../files/dbnconsulta-*.csv`). Avisa (sin frenar) las realizadas que ya figuran
  realizadas en `dbn_consulta` o repetidas en lo que carga (mismo CUIT de débito
  y comprobante): son envíos distintos y la conciliación las marca como
  "Enviada más de una vez".
  Para pedir la devolución de las repetidas: `node scripts/duplicadas-debin.js`
  (desde `node/`; opciones `--desde`/`--hasta` yyyy-MM-dd, `--out`, `--dir`)
  genera `duplicadas-debin.csv` con una fila por cada DEBIN de más (el que hay
  que devolver) y el original como referencia.
- **Solo en IBS**: un débito sin ninguna transferencia en ApiCore. Los débitos
  de transferencias hechas fuera del rango pero que sí figuran realizadas en
  `dbn_consulta` se explican aparte (informativo, "débitos de otras fechas").

Los totales por moneda y tipo (pesos/dólares × mismo titular/terceros)
comparan lo que ApiCore espera debitado (sin las pendientes ni las
acreditaciones con error) contra los débitos vigentes de IBS. Hay descarga en
CSV de las diferencias (con moneda y fecha).

Hace falta correr `deploy/mariadb-schema.sql`: agrega la columna
`calendario_feriados` y dos índices de `dbn_consulta` (`ejecutado_en` y
`id_comprobante`) para que las búsquedas por rango y por comprobante no
recorran toda la tabla. Una corrida cortada antes de registrar sus
transferencias no aparece (las transferencias se registran fila por fila, ver
"Prevención de operaciones duplicadas"); las anteriores a esa mejora y a que
`dbn_consulta` funcionara (2/11) pueden no estar.

**Diagnóstico de transferencias.** Para investigar un día puntual (en el
servidor, carpeta `node/`):

```
node scripts/diagnostico-transferencias.js --desde 2026-11-12 [--hasta 2026-11-12] \
     [--comprobante 30680] [--csv diagnostico.csv]
```

Corre la misma conciliación que la pantalla (solo lectura) y muestra las
consultas de Sybase que ejecutó, los totales ApiCore vs IBS, un cuadro por día de
la transferencia, los comprobantes donde lo que ApiCore espera debitado no
coincide con IBS (aunque no figuren en Diferencias) y, con `--csv`, el detalle de
cada comprobante con su clasificación. El semáforo de transferencias toma el peor
indicador: rojo si hay diferencias (salvo débitos pendientes), débitos solo en
IBS, rechazadas que figuran en IBS o totales que no coinciden; amarillo si solo
hay débitos pendientes en IBS.

**Débitos pendientes con o sin saldo.** En las tres conciliaciones con débitos
pendientes (transferencias con IBS, Loop y FX), para cada pendiente se consulta en
Sybase el saldo disponible de la cuenta del día de proceso (`sdodiaope` de
`tgl_saldodia_oper`, `node/lib/saldosCuentas.js`): si alcanza para el importe
pendiente queda como **"Débito pendiente con saldo"**; si no alcanza o la cuenta
no tiene saldo del día, **"Débito pendiente sin saldo"**. Se compara cada
pendiente por separado. Si la consulta falla se avisa y queda "Débito pendiente".

### Informe de movimientos pendientes

Panel izquierdo, grupo **Conciliaciones** → **Informe de movimientos pendientes**.
"Generar informe" consulta en IBS los débitos pendientes (`tgl_deb_pendientes`) de
los códigos de movimiento configurados en **Parametría → Informe de movimientos
pendientes** (tabla `informe_pendientes_movimientos`: código y descripción; solo
admin), con el documento del cliente (`tcl_VinculoCli_Cue`; si la cuenta tiene
cotitulares, los documentos quedan juntos en una fila). Para cada pendiente se
consulta el saldo disponible de la cuenta (una sola consulta para todas): **con
saldo** si `sdodiaope` alcanza para el importe, **sin saldo** si no. Indicadores
(total, con saldo, sin saldo, por moneda), filtros por saldo, moneda y movimiento,
y "Exportar CSV" de lo que muestra la tabla. API: `GET /api/informe-pendientes`
(también para el rol conciliador) y `GET`/`POST /api/informe-pendientes/movimientos`
(solo admin).

### Prevención de operaciones duplicadas

Antes de procesar ninguna fila de un CSV, la UI manda al servidor las
`(cuit, numeroComprobante)` de **todo el archivo** en una sola consulta
(`POST /api/check-operations`) para saber cuáles ya se procesaron con
éxito antes — evita duplicar un débito/crédito/alta de plazo fijo real por
subir el mismo archivo dos veces, o por repetir un comprobante en un
archivo distinto. Si el chequeo en sí falla (error de red, servidor caído),
se aborta el archivo entero por seguridad — no sigue de largo como si no
hubiera duplicados.

Una fila cuyo `(cuit, numeroComprobante)` ya está registrado queda
**bloqueada directamente, sin excepción ni confirmación**: no se llama a
ningún endpoint del banco para esa fila (se chequea antes incluso que la
cuenta en Sybase) y termina en `pfouterror-...` con el motivo del bloqueo.
No hay forma de "forzar" el reproceso desde la UI — si hace falta de
verdad, hoy solo se puede borrando la fila correspondiente de la tabla
`operaciones_procesadas` en MariaDB.

El registro (tabla `operaciones_procesadas`, ver "Base de datos
(MariaDB)"; `processedOperationsStore.js`/`ProcessedOperationsStore.psm1`)
solo se llena con operaciones que **realmente se dieron de alta** (mismo
criterio que decide si una fila entra a `pfout-...`) — nunca con filas que
fallaron o se bloquearon, así que sí se pueden reintentar sin quedar
frenadas para siempre por su propio intento fallido. Cada operación se
registra **apenas se confirma su alta** (`POST /api/register-operations`
con esa sola fila), no recién al terminar todo el archivo: si el proceso se
corta a mitad de camino (pestaña cerrada, red caída), lo que ya se dio de
alta en el banco queda igual protegido contra un reintento. Al terminar el
archivo se vuelve a mandar el lote completo como respaldo (el `INSERT ...
ON DUPLICATE KEY UPDATE` hace que repetir el registro no tenga efecto).
"Pago de Plazo Fijos" hace lo mismo con `pf_pagado`
(`POST /api/plazos-fijos-pagados`, fila por fila y de nuevo al final).

**"Transferencia DEBIN - File"** tiene el mismo esquema, con `dbn_consulta`
como registro:

- Antes de procesar el archivo, `POST /api/check-transferencias` busca qué
  pares `(debitoCuit, idComprobante)` ya tienen una transferencia
  **realizada** (`realizado = 's'`). Esas filas se bloquean sin llamar al
  banco y van al archivo de error con el motivo. Las rechazadas antes no
  bloquean: se pueden reintentar. Si el chequeo falla, se aborta el archivo.
- Cada transferencia se registra en `dbn_consulta` **apenas se hace**
  (`POST /api/dbn-consulta-rows`, `realizado = 's'`, `errorConsulta =
  'Consulta de estado pendiente'`), y cada rechazo de negocio / límite
  diario / CUIT que no coincide apenas se rechaza. Al terminar el archivo,
  el guardado de `dbnconsulta-...csv` actualiza esas mismas filas (por
  `idMensaje`) con el resultado de la consulta de estado, en vez de
  insertar filas nuevas. Así, si el proceso se corta, lo que ya se
  transfirió queda protegido contra un reintento y sigue sumando al límite
  diario y a la conciliación.

Para desbloquear a mano una transferencia, hay que borrar (o pasar a
`realizado = 'n'`) su fila en `dbn_consulta`.

Cada vez que `POST /api/check-operations` encuentra una o más operaciones
duplicadas se deja constancia en `logs/security.log`, con el usuario que
subió el archivo y el detalle de cada `(cuit, numeroComprobante)`
bloqueado (misma línea de tiempo que logins, ejecuciones de flows, etc.).

### Variables de sistema (fecha/hora sin pedirlas al usuario)

Además de los inputs del usuario y las variables extraídas de pasos previos,
todo flow tiene disponibles automáticamente:

- `{{nowDate}}` — fecha actual, `yyyy-MM-dd`.
- `{{nowDateTime}}` — fecha y hora actual, `yyyy-MM-dd HH:mm:ss`.
- `{{nowTime}}` — hora actual, `HH:mm:ss`.
- `{{nowCompact}}` — fecha y hora actual sin separadores, `yyyyMMddHHmm`
  (útil para IDs de mensaje tipo `202608251243`).
- `{{idMensajeGenerado}}` — `IdMensaje` generado automáticamente,
  `PFC` + fecha y hora actual sin separadores con segundos y milisegundos,
  `yyyyMMddHHmmssfff` (ej. `PFC20260828143205123`). Los milisegundos al
  final son para que no se repita entre filas de un mismo archivo (con solo
  segundos, dos filas procesadas dentro del mismo segundo tendrían el mismo
  valor). `Invoke-Flow` la recalcula en cada corrida (una por fila en un
  flow CSV) como valor por defecto, pero
  "Alta de Plazo Fijos - File" la genera del lado del cliente
  (`wwwroot/app.js`, `generateIdMensaje`) y la manda como input de la fila
  (un input pisa la variable de sistema del mismo nombre) — así el cliente
  conoce el valor exacto usado en cada fila y lo puede agregar a "Descargar
  detalle de Plazos Fijos..." (el servidor no lo devuelve en la respuesta).
  `idMensaje` no es una columna del CSV de entrada: se genera solo por fila.

Útil para campos como `FechaMovimiento`/`FechaNegocio`/`FechayHoraMensaje`
que el sistema debe completar solo, sin que el usuario los tenga que tipear
(ver `Flows/plazo-fijo-cocos-files-sql.json`). `{{nowCompact}}` queda
disponible para el que lo necesite, aunque hoy ningún flow lo usa.

### Inputs con opciones fijas (selector en vez de campo de texto)

Un input puede declararse como selector en lugar de caja de texto libre,
útil cuando el valor real que espera la API es un código interno (`"C"`,
`" "`, etc.) que no tiene sentido que el usuario tipee a mano:

```json
{
  "variableName": "tipoMovimiento",
  "label": "Tipo de movimiento",
  "type": "select",
  "options": [
    { "label": "Crédito", "value": "C" },
    { "label": "Débito", "value": " " }
  ],
  "defaultValue": "C"
}
```

Sin `"type": "select"` (o sin `"options"`), el input se renderiza como
siempre, una caja de texto.

Con `"type": "textarea"` el input se renderiza como una caja de texto
multilínea (4 filas) en vez de un `<input>` de una sola línea — útil para
texto largo, como una consulta SQL escrita a mano. Ninguno de los dos flows
que quedan hoy usa `select` ni `textarea`, pero ambos tipos siguen
disponibles para el próximo flow que se agregue.

### Flow "Recupera cuentas (SQL)"

`Flows/recupera-cuentas-sql.json` es una consulta SQL fija que trae, por
cada `nrodoc` + `sistcod` (código de sistema 4/5, moneda 0, estado de cuenta
1/2), la `cuecod` más chica, sin duplicados (`GROUP BY nrodoc, sistcod` +
`MIN(cuecod)`). El único input manual es `nrodoc`, que se pega tal cual
dentro del `IN (...)` de la consulta — admite uno o varios números de
documento separados por coma (ej. `20308626971` o
`20308626971,23237103769`).

`nrodoc`/`cuecod` se traen con `CAST(... AS VARCHAR(20))` en vez de como
número — no es un capricho de formato: probando con un driver ODBC (no
Sybase) durante el desarrollo, un `nrodoc` de 11 dígitos volvió truncado
y con el signo cambiado porque el driver reportó la columna como entero
de 32 bits en vez de uno más ancho. Devolverlo como texto evita depender
de que el driver ODBC infiera bien el tipo — para un identificador
(no algo con lo que se hagan cuentas) no hay ninguna desventaja.

Tiene `"hidden": true` (ver "Cómo definir un flow nuevo"): no aparece en la
lista de flows de la UI porque no está pensado para elegirse a mano — lo usa
"Alta de Plazo Fijos - File" por atrás (`wwwroot/app.js`, función
`fetchAccountsByCuit`) para buscar, en una sola consulta, las cuentas de
todos los CUIT de un archivo antes de procesar ninguna fila. Sigue siendo
ejecutable por nombre vía `/api/run` si hiciera falta correrlo suelto.

### Flow "Alta de Plazo Fijos - File"

`Flows/plazo-fijo-cocos-files-sql.json` carga un archivo `.csv` con
operaciones de Plazo Fijo y, por cada fila,
busca las cuentas del cliente en Sybase, debita de Cuenta Corriente,
acredita en Caja de Ahorro y da de alta el Plazo Fijo. El CSV de entrada
tiene 6 columnas (más la fila de encabezado, que se descarta — ver "Flows
que cargan sus inputs desde un archivo CSV"), en este orden: `CUIT,
Apellido y Nombre, Monto, Plazo, Nro_Comprobante, Circuito`. `Apellido y
Nombre` (input
`apellidoNombre`) se usa en el `Renglon2` del paso de débito — ver más abajo.
`idMensaje` no es columna del CSV: se genera solo por fila
(`{{idMensajeGenerado}}`, ver "Variables de sistema").

`Circuito` decide, fila por fila, cuáles de los 3 steps se ejecutan (ver
`wwwroot/app.js`, función `runFlowFromCsv`):

- `0`: flujo completo, como antes — débito en Cuenta Corriente, crédito en
  Caja de Ahorro y alta de Plazo Fijo.
- `1`: solo la API de alta de Plazo Fijo — no se debita Cuenta Corriente ni
  se acredita Caja de Ahorro. Las cuentas (`cuecodSistema5`/`cuecodSistema4`)
  se siguen resolviendo igual que para cualquier fila (`fetchAccountsByCuit`
  las busca para **todos** los CUIT del archivo antes del loop, sin importar
  Circuito); esta fila simplemente no ejecuta los dos primeros steps. El
  step de alta se corre por nombre vía `/api/run` contra
  `Flows/plazo-fijo-cocos-files-solo-alta.json` ("Alta de Plazo Fijo
  (solo)"), un flow oculto (`"hidden": true`, no aparece en la lista) con el
  mismo step 3, body y `omitIfNull` que el flow completo.
- Cualquier otro valor: la fila queda directamente en error (`El campo
  Circuito debe ser 0 o 1...`), sin llamar a ningún endpoint del banco.

El resumen por step (`#csvSummary`) refleja esto: una fila con Circuito = 1
suma "sin ejecutar (Circuito = 1)" en los steps 1 y 2 en vez de contarlos
como error.

**El flow en sí solo tiene 3 steps HTTP** (débito en Cuenta Corriente,
crédito en Caja de Ahorro, alta de Plazo Fijo) — **no** tiene ningún step
SQL. La búsqueda de cuentas en Sybase no se hace por fila: la UI
(`wwwroot/app.js`, función `fetchAccountsByCuit`) junta los CUIT **únicos**
de todo el archivo antes de procesar ninguna fila y hace **una sola**
consulta a Sybase para todos juntos (reusando el flow "Recupera cuentas
(SQL)", que ya soporta una lista de `nrodoc` separados por coma) — en vez
de una consulta por fila, o incluso una por cada CUIT repetido. El
resultado se guarda en un `Map` en memoria (`cuit -> {cuecodSistema5,
cuecodSistema4}`) y, al procesar cada fila, esos dos valores se agregan
como inputs extra (`cuecodSistema5`/`cuecodSistema4`) además de las 6
columnas del CSV — el motor no exige que un input declarado en `flow.inputs`
sea la única fuente de variables, así que esto funciona sin declararlos ahí
(si estuvieran en `inputs`, la UI los pediría como columnas del CSV, que ya
no lo son).

Si no se encontró `cuecodSistema5` (Caja de Ahorro, adonde va la plata)
para el CUIT de una fila, esa fila queda directamente en error **sin
llamar a ningún endpoint del banco** — nunca se debita de Cuenta Corriente
sin saber a qué cuenta acreditar. Si no se encontró `cuecodSistema4`
(cuenta administrativa de Plazo Fijo, campo opcional para el banco), la
fila sigue igual, pasando el texto literal `null` para esa variable — el
alta de Plazo Fijo se arma con `"codigoCuenta": null` (JSON válido) y el
step usa `"omitIfNull": ["codigoCuenta"]` (campo opcional de un step HTTP,
en `modules/FlowEngine.psm1`) para borrar esa clave del body antes de
mandarlo, en vez de mandarla vacía o en `null` — el banco espera que
directamente no aparezca. Con cuenta encontrada, `codigoCuenta` sigue
yendo como número sin comillas (`"codigoCuenta": 2104`).

Si algún valor de la primera columna no es puramente numérico, se aborta
el archivo entero antes de mandar ninguna consulta (defensa contra
inyección SQL al armar la lista de CUIT para el `IN (...)`).

**Renglon1/Renglon2/Renglon3** de los dos pasos de débito/crédito no salen
de Parametría (ver "Módulo de parametría" más arriba: ese campo se sacó):

- Paso 1, débito en Cuenta Corriente — armados por fila, con datos del
  cliente: `Renglon1` = `"Benef.: CUIL Nro.:" + cuit`, `Renglon2` =
  `"Nom.:" + apellidoNombre`, `Renglon3` fijo en `"Ref.: VAR"`.
- Paso 2, crédito en Caja de Ahorro — fijos, iguales en todas las filas (el
  "Orig." de la operación es siempre Cocos Capital S.A., no el cliente):
  `Renglon1` = `"Orig.: CUIL Nro.: 30708424478"`, `Renglon2` =
  `"Nom.: Cocos Capital S.A."`, `Renglon3` = `"Ref: VAR"` (sin el punto
  después de "Ref", a diferencia del paso 1 — así lo pidieron).

### Flow "Pago de Plazo Fijos"

`Flows/pago-plazo-fijos.json` paga los plazos fijos que dio de alta "Alta
de Plazo Fijos - File" cuando vencen: por cada uno, debita de la Caja de
Ahorro que lo fondeó (columna `caja_ahorro` de `operaciones_procesadas`) y,
si el débito salió bien, acredita el mismo importe en la Cuenta Corriente
(`cuentaCorriente.codigoCuenta` de Parametría). Si el débito falla, el
crédito no se ejecuta (el motor corta la cadena en el primer error de un
step, ver "Variables de sistema" e `invokeFlow` en `flowEngine.js`).

A diferencia de los otros flows de archivo, **no tiene un CSV de entrada**:
las filas a pagar salen de una consulta a `operaciones_procesadas` con
`fecha_vencimiento` = fecha de proceso bancaria, `tipo_circuito = '0'` (un
plazo fijo dado de alta con Circuito = 1 no se paga por acá) y
`pf_pagado = 0` — ver `findOperationsToPay` en
`node/lib/processedOperationsStore.js`, `GET /api/plazos-fijos-a-pagar`.

**"Hoy" no es la fecha del sistema operativo del servidor**, es la fecha de
PROCESO del banco: `handlePlazosFijosAPagarGet`/`getFechaProcesoBancaria`
(`node/server.js`) consultan, antes de tocar `operaciones_procesadas`, la
tabla `tgl_fechaproceso` de Sybase:

```sql
SELECT sistcod, CONVERT(CHAR(10), fecproceso, 103) AS fecproceso
FROM tgl_fechaproceso
WHERE sistcod IN (3, 4, 5) AND succod = 1 AND estado = 10
```

(3 = Cuenta Corriente, 4 = Plazo Fijo, 5 = Caja de Ahorro — los 3 sistemas
que este flow toca). Si no devuelve exactamente 3 filas, o sus 3 fechas no
coinciden entre sí, `GET /api/plazos-fijos-a-pagar` devuelve 400 sin tocar
`operaciones_procesadas` (mejor no mostrar nada que mostrar una lista con
la fecha equivocada) — la UI lo muestra como cualquier otro error de
"Buscar plazos fijos a pagar". `CONVERT(..., 103)` fuerza `dd/mm/yyyy` sin
hora, sea cual sea el `dateformat`/idioma de la sesión de Sybase — mismo
formato en el que queda guardado `fecha_vencimiento` en
`operaciones_procesadas` (texto libre tal como lo devolvió el banco al dar
de alta el plazo fijo, ver `formatDateOnlyDMY` en `dateUtil.js`) — se
compara por igualdad exacta de string, no como fecha, así que una
instalación cuyo banco devuelva `fecha_vencimiento` en otro formato
necesita ajustar esa función o el estilo del `CONVERT`.

Esa misma fecha de proceso (convertida a `yyyy-MM-dd` con `convertDMYToISO`
en `dateUtil.js`, como `fechaProcesoISO` en la respuesta de
`GET /api/plazos-fijos-a-pagar`) viaja como input `fechaProceso` al correr
cada fila — **no** es la fecha del reloj del servidor al momento de
"Confirmar y pagar" (que puede ser más tarde que la búsqueda, o directamente
otro día): `FechaMovimiento`/`FechaNegocio` del débito y el crédito usan
`{{fechaProceso}}` en vez de `{{nowDate}}`, y `FechayHoraMensaje` combina
esa fecha con la hora real del momento (`{{fechaProceso}} {{nowTime}}`) —
mismo criterio que el resto de los flows para la hora del mensaje en sí,
pero sin perder la fecha de negocio correcta.

En la UI, seleccionar este flow en la lista muestra un panel propio (no el
form genérico ni la carga de CSV): un botón **"Buscar plazos fijos a
pagar"** trae la lista y la muestra en una tabla (CUIT, Apellido y Nombre,
Nro_Comprobante, Importe, Caja de Ahorro, Vencimiento) antes de tocar nada,
y recién después se puede apretar **"Confirmar y pagar"**, que corre el
flow una vez por fila (`runPagoPlazoFijos`/`confirmarPagoPlazoFijos` en
`wwwroot/app.js`). Todas las filas de una corrida comparten un solo log
(mismo criterio que el resto de los flows de archivo). Al terminar, se
llama a `POST /api/plazos-fijos-pagados` con las filas cuyos 2 steps
salieron bien (no con todas): eso marca `pf_pagado = 1` en
`operaciones_procesadas` (`markOperationsPaid`). Una fila con el débito en
error nunca se marca (ni se intenta el crédito), así vuelve a aparecer en
la próxima búsqueda sin haber tocado ninguna cuenta.

Al terminar la corrida se guardan (en `files/`, mismo `runId` que el log de
la corrida, ver `deriveRunId`) hasta **2 archivos de salida** — mismo
criterio de "un archivo ok + un archivo error, con motivo" que el resto de
los flows de archivo:

- `<runId>.csv` — una fila por plazo fijo pagado con éxito (los 2 steps en
  `Success`).
- `<runId>-error.csv` — una fila por plazo fijo que no se pudo pagar (el
  débito falló, o el crédito falló después de un débito exitoso, o la fila
  ni siquiera tenía `caja_ahorro` guardada), con el motivo del fallo.

Los dos comparten las mismas columnas de "datos del pago del PF" (más
`motivo` en el de error), un `IdMensaje` generado por fila
(`generateIdMensaje`, mismo criterio que "Alta de Plazo Fijos - File") que
identifica esa corrida del pago — no es el mismo `IdMensaje` que se usó al
dar de alta el plazo fijo:

`idMensaje, cuit, apellidoNombre, numeroComprobante, importe, cajaAhorro, fechaVencimiento[, motivo]`

**Transacciones de Parametría usadas**: débito en Caja de Ahorro con
`{{cajaAhorroTransaccionDebito}}`, crédito en Cuenta Corriente con
`{{ctaCteTransaccionCredito}}` — las mismas 2 columnas nuevas que agregó
"Separar transacción débito/crédito en Parametría" (ver "Módulo de
parametría" más arriba), que hasta este flow no las usaba ningún otro.

**Renglon1/Renglon2/Renglon3**, simétrico a "Alta de Plazo Fijos - File"
pero con los roles invertidos (acá el cliente es quien recibe el débito, no
quien lo origina):

- Paso 1, débito en Caja de Ahorro — fijos, iguales en todas las filas (el
  "Benef." de la operación es siempre Cocos Capital S.A.): `Renglon1` =
  `"Benef.: CUIL Nro.: 30708424478"`, `Renglon2` = `"Nom.: Cocos Capital
  S.A."`, `Renglon3` = `"Ref: VAR"`.
- Paso 2, crédito en Cuenta Corriente — armados por fila, con datos del
  cliente (columna `apellido_nombre` de `operaciones_procesadas`, agregada
  junto con este flow): `Renglon1` = `"Orig.: CUIL Nro.:" + cuit`,
  `Renglon2` = `"Nom.:" + apellidoNombre`, `Renglon3` fijo en `"Ref.: VAR"`.

### Flow "Transferencia DEBIN"

`Flows/transferencia-debin.json` transfiere plata vía DEBIN/CVU contra un
servicio **distinto** del resto de los flows: Nova-Link
(`POST /api/debin/cuenta/credin`), no el core bancario (IBS-Link). No es un
flow CSV — un input por campo, una transferencia por corrida.

Tiene `"hidden": true`: no aparece en la lista de flows de la UI (se usa
"Transferencia DEBIN - File" en su lugar, incluso para una sola
transferencia) — sigue siendo ejecutable por nombre vía `/api/run` si
hiciera falta correrlo suelto.

**Usa el mismo perfil que el resto de los flows** ("Testing", en
`profiles.sample.json`) — no hace falta crear ni seleccionar un perfil
aparte. Lo logra con dos campos en el flow (ver "Un perfil, más de un
servidor (`novaBaseUrl`)" más arriba para el detalle completo):

- `"baseUrlField": "novaBaseUrl"` — arma la URL contra `<perfil>.novaBaseUrl`
  en vez de `<perfil>.baseUrl` (que sigue siendo el de IBS-Link, para el
  resto de los flows).
- `"authOverride": "None"` — no manda el header de auth OAuth2 del perfil
  (Nova-Link se autentica con el certificado cliente del perfil — TLS mutuo,
  ver "Certificado cliente (TLS mutuo)" más arriba —, no con un token).

Esto reemplaza un diseño anterior (perfiles separados "Testing IBS-Link" /
"Testing Nova-Link", con el flow atado a uno de los dos) que nació de un
error real: corrió una vez con el perfil de IBS-Link seleccionado (quedaba
de haber usado "Alta de Plazo Fijos - File" antes) y el request fue a parar
a `https://ibs-twapi03.voii.com.ar/ibsapi/api/debin/cuenta/credin`, que por
supuesto no existe (404, "no type was found that matches the controller
named 'debin'"). Con un solo perfil para los dos flows, ese error deja de
ser posible: no hay un perfil equivocado que dejar seleccionado.

**Todos los campos del body son inputs del formulario** — a diferencia del
resto de los flows, acá no hay nada fijo en Parametría ni hardcodeado en el
`bodyTemplate` (ni siquiera la cuenta de débito/origen, que en otros bancos
suele ser fija: acá varió entre los dos ejemplos reales que se usaron para
armar este flow, así que queda a criterio de quien lo corre en cada
transferencia). 26 inputs en total:

- `credito.*` (CUIT/CBU/banco/sucursal/titular de quién recibe) y `debito.*`
  (lo mismo, de quién manda la plata).
- `clienteId`, `concepto`, `idUsuario`, `idComprobante`, `internalCode`,
  `moneda`, `importe`, `mismoTitular` (selector Sí/No).
- `ipCliente`, `tipoDispositivo`, `plataforma`, `imsi`, `imei`, `lat`, `lng`,
  `precision` (van dentro de `datosGenerador` en el body — datos de un
  cliente final que esta app normalmente no tiene, por ser una integración
  servidor a servidor; se dejan en blanco salvo que haga falta mandar algo).

Varios de estos campos casi no cambian entre transferencias (`idUsuario`,
`moneda`, `tipoDispositivo`, `internalCode`, `clienteId`) y por eso tienen
`defaultValue` precargado en el formulario — pero siguen siendo editables:
si mañana hace falta que alguno sea distinto por transferencia, no hace
falta tocar el flow, ya está expuesto.

La respuesta trae el resultado de la evaluación de la transferencia en
`params.response.respuesta` (`codigo`/`descripcion`/`id`/`estado`) — se
extraen como variables (`extractVariables`: `codigoRespuesta`,
`descripcionRespuesta`, `idRespuesta`) por si un flow futuro necesita
encadenar algo con ese resultado; hoy no los usa nada más, quedan
disponibles en el log igual que cualquier respuesta.

**A propósito:** el `Content-Type` del request es
`application/x-www-form-urlencoded`, aunque el body sea JSON — así es como
Nova-Link espera este endpoint (confirmado contra un curl real que funciona
con esa combinación). No es un error del flow; si Nova-Link cambia esa
exigencia, es el único header que hay que tocar en `Flows/transferencia-debin.json`.

### Flow "Transferencia DEBIN - File"

`Flows/transferencia-debin-files.json` es la versión por archivo `.csv` de
"Transferencia DEBIN": una transferencia por fila, contra el mismo servicio
Nova-Link y con el mismo mecanismo `baseUrlField`/`authOverride` que la
versión manual (ver más arriba). El CSV de entrada tiene 9 columnas (más
la fila de encabezado, que se descarta — ver "Flows que cargan sus inputs
desde un archivo CSV"), en este orden: `CUIT destino, CBU destino, Nombre
destino, CUIT origen, CBU origen, Nombre origen, Nro. comprobante, Moneda,
Monto`.

A diferencia de "Transferencia DEBIN" (manual, 26 inputs, todo a mano), acá
la mayoría de los campos del body salen de tres fuentes distintas:

- **Columnas del CSV, tal cual** — `credito.cuit`/`cbu`/`titular`,
  `debito.cuit`/`cbu`/`titular`, `idComprobante`, `moneda`, `importe`.
- **Calculados por fila** (no son columna del archivo — el motor de
  templates solo reemplaza `{{var}}`, no recorta strings ni compara
  valores, así que esto se resuelve en `wwwroot/app.js`, dentro de
  `runFlowFromCsv`, antes de llamar al flow):
  - `credito.banco`/`debito.banco` = los primeros 3 dígitos del CBU
    correspondiente (destino/origen).
  - `credito.sucursal`/`debito.sucursal` = los 4 dígitos siguientes del
    mismo CBU (posiciones 4 a 7).
  - `mismoTitular` = `"1"` si el CUIT destino y el CUIT origen de la fila
    son iguales, `"0"` si son distintos.
  - Si algún CBU no tiene exactamente 22 dígitos numéricos, la fila queda
    en error (`El CBU ... no tiene 22 dígitos numéricos.`) sin llegar a
    llamar a Nova-Link.
- **Fijos para todo el archivo** (hardcodeados en el `bodyTemplate`, no se
  piden por fila ni salen de Parametría): `concepto` = `"VAR"`, `ClienteId`
  = `"0"`, `idUsuario` = `16`, `internalcode` = `" "` (un espacio), y todo
  `datosGenerador` (`ipCliente`, `plataforma`, `imsi`, `imei`, `precision`
  en blanco; `tipoDispositivo` = `"04"`; `lat`/`lng` = `"0"`) — son datos de
  un cliente final que no existen en una carga por archivo.

**Límite diario por CUIT origen, moneda y destinatario.** La columna
"Moneda" del CSV (y la que queda guardada en `dbn_consulta`) no trae el
texto "ARS"/"USD": trae el código numérico que espera Nova-Link (ISO
4217 — `"032"`/`"32"` = ARS, `"840"` = USD, ver `defaultValue` de
`"moneda"` en `Flows/transferencia-debin.json`). Los límites de Parametría
están pensados en ARS/USD, así que `normalizeMonedaCodigo`/
`normalizeMonedaCodigoLocal` (en `node/lib/debinOutputStore.js` y
`wwwroot/app.js` respectivamente) traducen el código antes de comparar o
de armar cualquier clave de acumulado — sin esto, `"32"` nunca matcheaba
la clave `"ARS"` y el límite quedaba sin aplicarse nunca (fail-open, pero
por el motivo equivocado: no porque no hubiera límite configurado, sino
porque la comparación nunca encontraba la moneda).

Antes de procesar ninguna fila, `runFlowFromCsv` junta los CUIT origen
(`debitoCuit`) únicos de todo el archivo y hace una sola consulta a `GET
/api/transferencias-limite` (ver `handleTransferenciasLimiteGet` en
`node/server.js`): trae el límite diario configurado en Parametría, 4
valores totalmente independientes — moneda (ARS/USD) × destinatario (mismo
CUIT o terceros, según `mismoTitular`: `debin.limiteDiarioArsMismoCuit`/
`ArsTerceros`/`UsdMismoCuit`/`UsdTerceros` — vacío o `0` = sin límite para
esa combinación, no bloquea nada) y, para cada CUIT, cada moneda y cada
destinatario, cuánto ya transfirió hoy (`realizado = 's'` en
`dbn_consulta`, agrupado por `debito_cuit` + moneda normalizada + si
`credito_cuit = debito_cuit`, fecha local del servidor, ver
`getTransferidoHoyPorCuit`/`transferidoHoyKey` en
`node/lib/debinOutputStore.js`). Por cada fila, si el importe sumado al
acumulado de esa combinación exacta (CUIT + moneda + destinatario) supera
su límite, la fila queda en error (`Límite diario de transferencias en
ARS/USD a mismo CUIT/terceros superado...`) sin llamar a Nova-Link — mismo
criterio que un CBU inválido. Una fila en ARS a terceros nunca afecta el
acumulado/límite de, por ejemplo, USD a mismo CUIT (ni ninguna de las otras
3 combinaciones). El acumulado se actualiza EN MEMORIA tras cada
transferencia exitosa (no alcanza con lo que ya traía el servidor al
arrancar la corrida): si el mismo CUIT origen aparece dos veces en el mismo
archivo con la misma moneda y el mismo destinatario, la segunda fila ya ve
sumado el importe de la primera — mismo criterio que el Map de cuentas de
"Alta de Plazo Fijos - File" (ver `fetchAccountsByCuit`).

A diferencia de un CBU inválido o una operación duplicada (que solo dejan
constancia en `dbnouterror-...csv`), una fila bloqueada por el límite
diario **también** agrega una fila a `dbnconsulta-<timestamp>.csv` (y de
ahí a `dbn_consulta` en MariaDB) con `estadoCodigo = "Error"` y
`estadoDescripcion = "Transferencia no realizada, supera el limite
diario"` (sin tilde, a propósito — mismo criterio que el resto de los
motivos de este archivo, para evitar problemas de encoding al abrirlo en
Excel u otra herramienta que no detecte UTF-8 sin BOM) (`realizado = "n"`,
sin `codigoRespuestaTransferencia`/
`idOperacion`: el step "2. Transferencia DEBIN" nunca llegó a correr) —
mismo criterio que un rechazo de negocio o un mismatch de CUIT/CBU, para
que el límite diario quede visible en el mismo lugar que el resto de los
rechazos en vez de solo en el archivo de error. Al tener `realizado = "n"`,
esta fila nunca se suma al acumulado de `getTransferidoHoyPorCuit` (que
filtra `realizado = 's'`), así que no hay riesgo de que una fila bloqueada
infle el consumo real del CUIT.

Al terminar, genera hasta 2 archivos de salida (no 3: ya no genera su
propio `dbnout-...csv`, ver "Archivos de salida (`files/`)" más abajo) con
el mismo timestamp que el log de la corrida: `dbnouterror-<timestamp>.csv`
(la fila de entrada + IdMensaje de cada fila que falló, mismo formato que
`pfouterror-...csv`) y `dbnconsulta-<timestamp>.csv` (ver más abajo, con su
propio timestamp — no comparte el de la corrida principal). El resultado
de cada fila también queda en el resumen por step en pantalla
(`#csvSummary`, con el motivo de error cuando el flow lo sabe distinguir)
y, con el detalle completo de cada request/response — incluidas las
consultas de estado de más abajo, todo en un solo archivo —, en el log
compartido de toda la corrida bajo `logs/http/` (ver "Logs en disco").

**Consulta de estado, al terminar todas las transferencias.** La respuesta
de la transferencia en sí solo trae el resultado de la evaluación inicial
del DEBIN, no necesariamente el estado final de acreditación — por eso,
después de procesar **todas** las filas del archivo (no intercalado fila
por fila), `runFlowFromCsv` espera **30 segundos** (`DEBIN_CONSULTA_DELAY_SECONDS`
en `wwwroot/app.js`, con un contador regresivo visible en pantalla —
`"Esperando 30s antes de consultar..."` — para que se note que la app
sigue viva y no que se colgó) antes de arrancar las consultas, dándole
tiempo a Nova-Link a terminar de resolver el DEBIN. Solo espera si hay algo
para consultar (ninguna fila con `realizado = "s"`, no espera nada). Recién
después corre una consulta por cada transferencia que sí se hizo
(`realizado = "s"`, con un `idRespuesta` disponible):
`GET /api/debin/cuenta/consultar/{id}` (`Flows/transferencia-debin-consultar.json`,
`"name": "Consulta DEBIN (solo)"`, oculto — mismo servidor/perfil/auth que
el resto), donde `{id}` es el `idRespuesta` que ya había quedado guardado
para esa fila (el campo `id` de `params.response.respuesta` en la
respuesta de la transferencia). El resultado de cada consulta se acumula
en `dbnconsulta-<timestamp>.csv` con el detalle **completo** de la
respuesta (se pidió explícitamente todo el `params.response`, no un
resumen) aplanado en columnas (`wwwroot/app.js`, `extractDebinConsultaFields`
+ `DEBIN_CONSULTA_COLUMNS` — un solo lugar donde agregar una columna si
Nova-Link suma un campo nuevo al futuro), más `idMensaje`/`idComprobante`
(para cruzar con el archivo de entrada) y `errorConsulta` (vacío salvo que
esa consulta puntual haya fallado — un error acá no aborta el resto: la
transferencia ya se hizo, la consulta es solo informativa). Columnas, en
este orden:

- Sobre + `respuesta`: `idOperacion` (el `id` consultado), `numError`,
  `titulo`, `mensaje`, `debugSrc`, `debugDesc`, `responseId`
  (`params.response.id`), `codigoRespuesta`/`descripcionRespuesta`
  (`respuesta.codigo`/`.descripcion` — ej. `"00"`/`"DEBIN ENCONTRADO"`),
  `evaluacionReglas`/`evaluacionPuntaje` (`respuesta.evaluacion.*`).
- `operacion` (todo dentro de `params.response.operacion`): `operacionId`.
- `comprador` (quien recibe): `compradorCodigo`/`compradorTitular`/
  `compradorCuit`, `compradorCuenta*` (`Banco`/`Sucursal`/`Terminal`/
  `Alias`/`Cbu`/`EsTitular`/`Moneda`/`Tipo`/`EndpointId`, de
  `comprador.cuenta`), `compradorEstadoDescripcion`/`compradorEstadoCodigo`
  (`comprador.estadoComprador.*` — ej. `"Adherido"`/`"00"`).
- `detalle`: `detalleFecha`/`detalleConcepto`/`detalleIdUsuario`/
  `detalleIdComprobante`/`detalleMoneda`/`detalleImporte`/
  `detalleDevolucion`/`detalleImporteComision`/`detalleComision`/
  `detalleFechaExpiracion`/`detalleDescripcion`/
  `detalleIdOperacionOriginal`/`detallePaymentReference`/
  `detalleCodigoPostal`/`detalleMcc`/`detalleDevolucionParcial`/
  `detalleForzado` — mismos nombres de campo que trae `detalle`, con el
  prefijo `detalle`.
- `vendedor` (quien manda la plata): mismas columnas que `comprador`
  (`vendedorCodigo`/`vendedorTitular`/`vendedorCuit`/`vendedorCuenta*`),
  sin `estadoComprador` (`vendedor` no lo trae).
- `estado`/resto de `operacion`: `estadoCodigo`/`estadoDescripcion`
  (`operacion.estado.*` — ej. `"ACREDITADO"`/`"0600 - ACREDITADO"`),
  `garantiaOk`, `tipoOperacion` (`operacion.tipo`), `loteId`,
  `fechaNegocio`.

Cualquier campo ausente en la respuesta (rama del JSON que no vino) queda
en blanco, no rompe la fila. Si ninguna fila llegó a transferirse, no se
genera este archivo.

### Flow "Consulta DEBIN"

`Flows/debin-consultar.json` es la versión manual, visible en la lista de
flows, del mismo `GET /api/debin/cuenta/consultar/{id}` que "Transferencia
DEBIN - File" ya corre automáticamente al terminar un archivo (ver arriba)
— para consultar una operación puntual sin tener que subir un CSV. Mismo
servidor/perfil/auth que el resto de los flows DEBIN (`baseUrlField`:
`novaBaseUrl`, `authOverride`: `"None"`). Un solo input, `idOperacion` — el
`id` que trajo la respuesta de la transferencia original
(`params.response.respuesta.id`, ver "Flow 'Transferencia DEBIN'"). Trae
`extractVariables` (`codigoRespuesta`/`descripcionRespuesta`/
`estadoCodigo`/`estadoDescripcion`) por si un flow futuro necesita
encadenar algo con el resultado; para una corrida manual sola, el JSON
completo de la respuesta ya se ve en la tabla de log.

Es un flow **distinto** de `Flows/transferencia-debin-consultar.json`
("Consulta DEBIN (solo)", oculto — ver "Flow 'Transferencia DEBIN - File'"
más arriba): mismo request, pero ese queda oculto de la lista porque es
uso interno del flow CSV, mientras que este es para correrlo a mano.

### Panel de resultado de un step SQL

Para cualquier flow cuyo último step sea `"type": "sql"` (hoy solo
"Recupera cuentas (SQL)", oculto de la lista pero renderiza igual si se
corre por nombre) la tabla de log paso a paso tampoco se muestra: en su
lugar aparece una tabla HTML con el array `rows` de la respuesta (columnas
= las que devuelve la consulta, en el mismo orden). El detalle completo
sigue disponible en su archivo bajo `logs/http/` y en "Guardar log...".

## Logs en disco

Cada **ejecución de un flow** escribe su **propio archivo** bajo
`logs/http/`, en vez de todas mezcladas en un único log compartido: así se
puede encontrar el request/response de una operación puntual (una
transferencia, un alta de Plazo Fijo) sin tener que buscar en un archivo
que crece para siempre. El nombre de archivo se arma como
`logs/http/<timestamp con milisegundos>-<contador>-<nombre del flow>.log`
(ej. `logs/http/20260908192634860-0001-alta-de-plazo-fijos-file.log`) — el
contador evita colisiones si dos corridas arrancan en el mismo milisegundo.

Para un flow que se corre a mano (una sola vez) "una ejecución" es una
sola llamada a `/api/run`, igual que siempre. Para un flow CSV, en cambio,
**todas las filas del mismo archivo subido comparten un solo log**: subir
un archivo de "Alta de Plazo Fijos - File" con 5 plazos fijos genera un
único `logs/http/...-alta-de-plazo-fijos-file.log` con los pasos de las 5
filas, no 5 archivos. Esto lo arma el cliente (`wwwroot/app.js`,
`runFlowFromCsv`): la primera fila del archivo no manda ningún nombre de
log, el servidor genera uno y lo devuelve en el header de respuesta
`X-Run-Log-File`; el cliente lo guarda y lo reenvía en el campo
`runLogFileName` del body de `/api/run` en cada fila siguiente del mismo
archivo, así todas terminan en el mismo log (`invokeFlow` en
`node/lib/flowEngine.js` / `Invoke-Flow` en `modules/FlowEngine.psm1`
valida que el nombre recibido tenga exactamente el formato de arriba antes
de confiarlo como ruta de archivo — cualquier otro valor se ignora y
genera uno nuevo). Para "Transferencia DEBIN - File", la consulta de
estado posterior (`Consulta DEBIN (solo)`, una llamada por transferencia)
es un flow distinto, así que junta sus propias filas en **su propio**
archivo compartido, aparte del de la transferencia.

Todos los steps de una misma corrida (ej. los 3 steps de una fila de "Alta
de Plazo Fijos - File": débito, crédito, alta de Plazo Fijo) van al mismo
archivo, cada uno con su bloque `>>> REQUEST` (método, URL, headers, body)
y, cuando llega, su bloque `<<< RESPONSE` (HTTP status, duración, body
completo sin el corte a 200.000 caracteres que sí tiene la UI) — en ese
orden cronológico, aunque el request se escribe antes de mandarse, así
queda registrado igual si la respuesta nunca llega. Si el step tira una
excepción **antes** de recibir cualquier respuesta (conexión rechazada,
timeout, DNS, certificado cliente mal configurado, URL inválida, etc.), se
escribe en cambio un bloque `<<< ERROR` con el mensaje de esa excepción y
la duración hasta el momento del error — sin este bloque, una falla de
conectividad (típicamente mTLS contra Nova-Link) dejaba el archivo con
el `REQUEST` pero ningún indicio de por qué no hubo respuesta. No se
registra la obtención interna del token OAuth2, para no loguear
`client_secret`.

Cada archivo es append-only mientras dura esa corrida (nunca se rota ni se
limpia solo) y **no se versiona** (`logs/` está en `.gitignore`, incluida
la subcarpeta `logs/http/`) porque va a contener datos bancarios reales —
números de cuenta, DNIs, importes. El header `Authorization` (y el header
de ApiKey, si el perfil usa ese tipo de autenticación) se guarda como
`***REDACTED***`, nunca el valor real. Con el tiempo `logs/http/` acumula
un archivo por operación — no hay rotación/limpieza automática; si hace
falta liberar espacio, es un borrado manual de los más viejos.

`logs/security.log` — ver "Auditoría" en "Módulo de seguridad" — vive en la
misma carpeta, tampoco se versiona. El registro antiduplicado y el de
dbnout-/dbnconsulta- viven en MariaDB (tablas `operaciones_procesadas` y
`dbn_out`/`dbn_consulta`), no en `logs/`.

## Limitaciones conocidas

- Soporta REST con ApiKey, Bearer estático u OAuth2 client_credentials. No
  soporta mTLS del lado servidor propio ni SOAP (sí mTLS como **cliente**,
  ver "Certificado cliente (TLS mutuo)").
- `apiKeyOrToken` se guarda en texto plano en MariaDB; `clientSecret`,
  `clientId`, `clientCertPassphrase` y la contraseña de Sybase se guardan
  cifrados (AES-256-GCM, ver "Campos cifrados").
- Los steps `"type": "sql"` requieren un driver ODBC de Sybase/SAP ASE ya
  instalado en la máquina (backend PowerShell) o el Open Client/Server de
  SAP con `isql` disponible (backend Node.js) — la app no instala ni
  empaqueta ninguno de los dos. Tampoco escapan el SQL armado por `query`
  (mismo mecanismo de texto plano que `pathTemplate`/`bodyTemplate`);
  pensado para inputs ya confiables, no para datos externos sin validar
  (ver "Steps de tipo SQL" más arriba). El backend Node.js además parsea
  la salida de texto de `isql` por posición de columna — ver "Conexión a
  Sybase en el backend Node.js" para el detalle y sus trade-offs conocidos.
- El **backend PowerShell** atiende un request HTTP a la vez
  (`HttpListener.GetContext()` sincrónico) — pensado para un solo usuario
  ejecutando flows manualmente, no para uso concurrente. El **backend
  Node.js** sí atiende requests en paralelo (I/O asíncrono nativo), pero
  ninguno de los dos backends fue pensado ni probado como servicio
  productivo con muchos usuarios concurrentes ejecutando flows largos al
  mismo tiempo.
- El diálogo de perfiles de la UI no expone los campos de OAuth2 más
  avanzados (`tokenParams`, `tokenHeaders`, `tokenAccessTokenPath`, etc.) —
  se completan con un `UPDATE` directo a MariaDB (ver "Configurar perfiles
  de conexión").
- Ningún step de un flow debe llevar body en un método `GET`/`HEAD`: el
  motor lo ignora aunque `bodyTemplate` esté definido, porque en Windows
  PowerShell 5.1 (.NET Framework) `HttpClient` tira una excepción si se le
  asigna body en esos métodos.
- La extracción de variables de la respuesta asume JSON; no soporta XML/SOAP.
