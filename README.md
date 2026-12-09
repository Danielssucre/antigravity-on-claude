# Antigravity on Claude v2.0 (`antigravity-bridge`)

**Runtime completo de Antigravity IDE dentro de Claude** (compatible con **Claude.ai Plugins**, **Claude Code** y **Claude Desktop**) + **Servidor MCP v2.0 de doble transporte (`stdio` y `--http`)** con **0 dependencias externas** (`Node.js >= 18`), costo **$0.00 USD**.

## 22 Herramientas MCP (`antigravity_*`)

### 1. Descubrimiento de Proyectos y Búsqueda de Código
- `antigravity_list_projects` — Descubre repositorios Git y proyectos en tu Mac (`branch`, `remote`, ruta y fecha), con filtro `query` (p. ej. `"soberano"`).
- `antigravity_list_dir` — Lista carpetas y archivos dentro de `$HOME` con tamaños y timestamps.
- `antigravity_find_files` — Búsqueda recursiva rápida por glob (`*.py`, `*.ts`) o subcadena.
- `antigravity_grep_search` — Búsqueda de texto o regex en código con coincidencias exactas `archivo:línea`.

### 2. Lectura, Creación y Edición Quirúrgica de Archivos
- `antigravity_read_file` — Lee código con numeración `1..N`, rangos `start_line..end_line` y *Head & Tail Guard* (`64 KB`).
- `antigravity_write_file` — Crea, sobrescribe o anexa archivos de forma atómica (`.tmp` + `renameSync`).
- `antigravity_edit_file` — Reemplazo quirúrgico exacto (`target_content` → `replacement_content`) sin reescribir archivos completos.
- `antigravity_mkdir_or_move` — Crea directorios (`mkdir`) o mueve/renombra rutas (`move`) sin riesgo de borrado accidental.

### 3. Ejecución Controlada de Terminal y Git
- `antigravity_run_command` — Ejecuta comandos (`git`, `npm test`, `node`, `python3`, `pytest`, etc.) en cualquier `cwd` de tu workspace con timeout (`15s`–`60s`) y firewall contra comandos destructivos o extracción de credenciales.

### 4. Artefactos de Antigravity Brain (Lectura + Escritura)
- `antigravity_list_artifacts`, `antigravity_read_artifact`, `antigravity_write_artifact` — Lee y crea planes/reportes directamente en `~/.gemini/antigravity/brain/`.

### 5. Cola Multi-Agente y Memoria Compartida
- `antigravity_status`, `antigravity_send_task`, `antigravity_list_tasks`, `antigravity_complete_task`, `antigravity_share_context`, `antigravity_read_context`.

### 6. Simbiosis: delegación con control de cuota
- `antigravity_quota` — Lee la cuota real (`agy usage`: pools Gemini y Claude/GPT, ventanas semanal y de 5 horas) y previsualiza qué se delegaría para cada nivel (`bulk`, `standard`, `hard`).
- `antigravity_dispatch` — Delega a un trabajador: un modelo gratis de Hermes (`hermes -z`, solo datos no sensibles) y/o un agente de Antigravity (`agy -p`), con enrutamiento según cuota y sensibilidad. Crea la tarea en el bus, guarda la salida completa en `~/.antigravity-claude-bridge/outputs/<task_id>.md` y devuelve solo un **digest corto**. Puede negarse (`keep_local` / `defer`) para proteger tokens escasos.
- Comando `/ag-simbiosis <objetivo>` — protocolo completo: cuota → clasificar → delegar → revisar → integrar.

**Política de cuota (sobre el % semanal restante):** `normal` (≥40%) todo; `tight` (<40%) las tareas `standard` bajan a esfuerzo bajo; `critical` (<15%) solo se delega trabajo `hard` (calidad primero); `exhausted` (≤3%) nada. Si la ventana de 5 horas está agotada, se aplaza o se usa el otro pool. Si la cuota no se puede leer, falla cerrado (usa `force` para saltarlo).

**Seguridad del despacho:** modo por defecto `plan` (solo lectura); `accept-edits` es opcional; `auto` y `--dangerously-skip-permissions` no están permitidos; el agente corre con `--sandbox`; `cwd` y `add_dirs` pasan por el mismo firewall de rutas que el resto de herramientas.

**Configuración opcional:** `AGY_BIN` (ruta del binario `agy`), `AG_ROUTES_JSON` (sobrescribe modelos por nivel, p. ej. `{"hard":["gemini-4-neon-xhigh"]}`). Revisa `agy models` para calibrar qué familia es más potente en tu cuenta.

**Costo a tener en cuenta:** cada llamada a `agy` consume ~25K tokens de overhead fijo (prompt del agente), así que conviene agrupar tareas pequeñas en una sola.

### 7. Instantáneas, Redacción de Secretos y Perfiles de Permisos
- `antigravity_snapshots` — Lista instantáneas previas a mutaciones (`action: "list"`, compacto hasta 20) o muestra un diff unificado recortado a 8 KB (`action: "diff"`).
- `antigravity_rollback` — Restaura contenidos previos y borra archivos nuevos (`dry_run: true` por defecto). Antes de aplicar crea su propia instantánea (reversible) y rehúsa si el archivo cambió después salvo `force: true`.
- **Instantáneas automáticas:** `write_file`, `edit_file` y `mkdir_or_move(move)` guardan copia previa en `<BRIDGE_DIR>/snapshots/<snap_id>/` (retención: máx. 200 instantáneas o 200 MB; archivos > 5 MB se marcan `skipped`) y devuelven `snapshot_id`.
- **Redacción de secretos (`redact.mjs`):** redacta automáticamente claves PEM, AWS (`AKIA`/`ASIA` + secret), GitHub, OpenAI/Anthropic (`sk-`), Google (`AIza`), Slack (`xox*`), JWT, `Authorization: Bearer`, asignaciones de secretos (≥8 chars) y valores literales de `BRIDGE_AUTH_TOKEN` o variables `*TOKEN|SECRET|KEY|PASSWORD*` (≥12 chars) en `run_command`, `read_file`, `read_artifact`, `grep_search` y el digest de `dispatch` (añade `redactions` cuando > 0).
- **Perfiles (`BRIDGE_PROFILE`):** `readonly` (12 herramientas de lectura), `standard` (21 herramientas; bloquea `run_command` y `dispatch` en `accept-edits`) y `power` (22 herramientas, por defecto). `antigravity_status` reporta el `profile` activo.

## Quién hace qué: el usuario pide, Claude decide

Claude no pregunta qué modelo usar: clasifica cada tarea por **sensibilidad** y **complejidad** y deja `worker: "auto"`.

| Sensibilidad | Complejidad | Quién trabaja |
| :--- | :--- | :--- |
| `private` (por defecto) | cualquiera | Solo Antigravity (con control de cuota) |
| `public` | `bulk` / `standard` | Antigravity; Hermes gratis solo como respaldo si Antigravity no puede (cuota) o falla |
| `public` | `hard` | Antigravity (sin respaldo gratuito) |

Antigravity es el trabajador por defecto. Hermes se elige a propósito (`worker: "hermes"`, solo datos `public`) cuando conviene otro arnés u otro modelo: el mismo modelo puede comportarse distinto según el arnés donde corre.

- **`private` es el valor por defecto y ante la duda.** Datos personales, médicos, financieros, credenciales, de clientes o código propietario nunca salen a modelos gratuitos de terceros (suelen registrar los prompts). `worker: "hermes"` con datos `private` se rechaza antes de crear la tarea.
- **Hermes** corre con `hermes -z` (una sola ejecución, sin sesión larga). Modelo por defecto `upstage/solar-mini-4-5:free` por el proveedor `nous` (sobrescribible con `HERMES_FREE_MODEL` / `HERMES_PROVIDER` o `hermes_model`). El éxito se decide con el `--usage-file` (`completed: true`), porque Hermes imprime los errores del proveedor con código de salida 0.
- **Guarda de solo lectura:** `hermes -z` aprueba todo automáticamente. En modo `plan` se compara `git status` antes y después; si el agente cambió algún archivo, la tarea se marca como fallida (`MODIFIED_FILES_IN_PLAN_MODE`) y se listan los archivos (no se revierte nada solo).
- **Medido (n=1 cada una, `solar-mini-4-5:free`, costo $0):** tarea trivial 12 s y 8.8K tokens; razonamiento sobre dos archivos 60 s y 166K tokens en 14 llamadas, respuesta correcta. Es lento pero no gasta cuota de Antigravity ni de Claude.
- **Evitar sesiones largas de Hermes sobre modelos Gemini:** comparten la cuota de Antigravity. Los trabajadores deben ser ejecuciones nuevas y cortas.

## Calibración de modelos y limitaciones conocidas

Todas las pruebas usan la misma tarea de solo lectura (`"lista los archivos .mjs de mcp-server y cuántas líneas tiene router.mjs"`; valor real: 5 archivos y `197` líneas). Cada fila es **una sola medición** (n=1): son indicios, no estadísticas. "Base" = prompt con solo el formato de respuesta; "+reglas" = además las reglas de ejecución de `wrapPrompt` (responder directo, sin planes, solo los comandos permitidos).

| Modelo | Prompt | Resultado | Tokens totales | Segundos | Cuota (semanal / 5h) |
| :--- | :--- | :--- | ---: | ---: | :--- |
| `gemini-4-hydrogen-low` | base | Correcto | 28,880 (+23,875 caché) | n/d | ≈0.5% / ≈0.5% por llamada (media de 4 llamadas: 22%→20% y 99%→97%) |
| `gemini-4-neon-high` | base, `plan` | **Falló**: respuesta vacía | 25,939 | 27.7 | ~1% (19%→18%) / 2% (91%→89%) |
| `gemini-4-neon-high` | +reglas, `plan` | Correcto | 34,784 (+71,948 caché) | 46.0 | sin cambio visible (17%→17% / 82%→82%; resolución de 1%) |
| `gemini-4-carbon-medium` | base, `plan` | **Falló**: escribió `implementation_plan.md` y pidió aprobación | 35,251 (+73,081 caché) | 60.1 | ~1% (18%→17%) / 4% (89%→85%) |
| `gemini-4-carbon-medium` | +reglas, `plan` | Correcto | 31,166 (+48,167 caché) | 30.1 | ~1% (17%→16%) / 2% (82%→80%) |
| `gemini-4-hydrogen-medium` | +reglas, `plan` | Correcto | 29,959 (+23,995 caché) | 15.4 | sin cambio visible (16%→17% / 80%→80%) |

**Causa del fallo de `neon-high` (medida con `--output-format stream-json`):** ejecutó `find mcp-server -name "*.mjs" | sort && wc -l mcp-server/router.mjs`. La verificación de permisos evalúa cada comando de la línea y `find` y `sort` no estaban en la lista de permitidos. Se reprodujo en modos `plan` y `accept-edits`: no era un problema de modo ni de calidad del modelo. Con las reglas de ejecución en el prompt, el mismo modelo usó solo `ls` y `wc` y respondió bien.

**Tarea de razonamiento sobre dos archivos (candidatos a la ruta `standard`)**

La tarea anterior es demasiado fácil para distinguir calidad, así que se probó otra: *"en `dispatchTask`, si `readUsage` falla y devuelve un `usage` vacío, ¿qué ocurre exactamente? (a) acción del router y por qué, (b) si se crea tarea en el bus y se lanza `agy`, (c) cómo forzar la delegación; cita archivo y función"*. Respuesta de referencia, verificada a mano en el código: (a) `keep_local`, por la guarda `pressure === "unknown" && !force` en `decide` (`router.mjs`); (b) no se crea tarea ni se lanza `agy`: `dispatchTask` devuelve `dispatched: false` (`dispatch.mjs`); (c) `force: true` salta la guarda.

| Modelo | (a) | (b) | (c) | Segundos | Tokens totales |
| :--- | :---: | :---: | :---: | ---: | ---: |
| `gemini-4-hydrogen-medium` | ✓ | ✓ | ✓ | 23.6 | 46,612 (+67,073 caché) |
| `gemini-4-carbon-medium` | ✓ | ✓ | ✓ (y cita además `server.mjs`) | 73.0 | 58,603 (+140,045 caché) |

Los números de línea que citaron ambos modelos coinciden con el código (comprobado con `grep`). Las dos llamadas juntas movieron la cuota de 17%→15% (semanal) y 80%→76% (5 h). Con respuestas igual de correctas, `hydrogen-medium` fue ~3 veces más rápido y gastó ~20% menos tokens, así que **se mantiene como ruta `standard` por defecto** (`DEFAULT_ROUTES` sin cambios). `carbon-medium` fue algo más exhaustivo; con una sola tarea no se puede afirmar que sea mejor en calidad fina.

**Limitaciones conocidas**
- Cuatro modelos tienen ejecuciones correctas registradas, con 1 o 2 mediciones cada uno: `hydrogen-low` (ruta `bulk`), `hydrogen-medium` (ruta `standard`), `neon-high` (ruta `hard`) y `carbon-medium`. Los demás niveles (`carbon-low/high`, `hydrogen-high/xhigh`, `neon` con otro esfuerzo) y los modelos Claude/GPT de Antigravity **no están validados**. Con las reglas de ejecución, `carbon-medium` pasó de fallar a responder bien. La tarea de razonamiento solo se probó con los dos candidatos a `standard`; `neon-high` (`hard`) no se probó con ella.
- Las lecturas de cuota tienen resolución de 1% y son ruidosas (el % semanal llegó a subir de 16% a 17% entre dos lecturas), así que los costos por llamada son aproximados.
- `agy` en modo headless no puede pedir permisos: lo que no esté en la lista se deniega y el agente queda sin respuesta. `dispatch` lo reporta como `EMPTY_RESPONSE`, con los comandos denegados (`denied_commands`) y los nombres sugeridos para `allow_commands` (`suggested_allow`).
- `find` está fuera de la lista por defecto a propósito (`-exec` y `-delete` permitirían modificar archivos aunque el modo sea `plan`). Se puede habilitar por llamada con `allow_commands: ["find"]` si la tarea lo justifica.
- Cada llamada a `agy` consume ~25–35K tokens de entrada (parte por caché en llamadas consecutivas): agrupa tareas pequeñas.
- La herramienta `antigravity_run_command` tiene un tope de 60 s por llamada; `antigravity_dispatch` usa su propio tiempo límite (240 s por defecto, hasta 900 s).

## Blindaje de Seguridad (Némesis v2.0)

- **Firewall de Credenciales**: Bloquea lecturas/escrituras sobre `~/.ssh`, `~/.aws`, `~/.gnupg`, `Keychains`, `Cookies`, `.env*`, `auth.json`, `*.pem`, `*.key`, `id_rsa` y symlinks que escapen de `$HOME`.
- **Autenticación Criptográfica de 256 bits en HTTP**: En modo `--http` con `BRIDGE_AUTH_TOKEN`, acepta tanto `Authorization: Bearer <token>` como URL de capacidad `/mcp/<token>` (ideal para `claude.ai` sobre HTTPS).

## Conexión Rápida en `claude.ai`

```bash
export BRIDGE_AUTH_TOKEN="$(openssl rand -hex 32)"
node mcp-server/server.mjs --http --port 8787
# En otra terminal:
cloudflared tunnel --url http://127.0.0.1:8787
```
Pega `https://<tu-tunel>.trycloudflare.com/mcp/$BRIDGE_AUTH_TOKEN` en **claude.ai → Plugins → Agregar → Agregar conector personalizado**.

## Tests E2E + Seguridad

```bash
npm test
```
