# Antigravity on Claude v2.0 (`antigravity-bridge`)

**Runtime completo de Antigravity IDE dentro de Claude** (compatible con **Claude.ai Plugins**, **Claude Code** y **Claude Desktop**) + **Servidor MCP v2.0 de doble transporte (`stdio` y `--http`)** con **0 dependencias externas** (`Node.js >= 18`), costo **$0.00 USD**.

## 20 Herramientas MCP (`antigravity_*`)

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
- `antigravity_dispatch` — Lanza un agente de Antigravity (`agy -p`) con enrutamiento de modelo según cuota. Crea la tarea en el bus, guarda la salida completa en `~/.antigravity-claude-bridge/outputs/<task_id>.md` y devuelve solo un **digest corto**. Puede negarse (`keep_local` / `defer`) para proteger tokens escasos.
- Comando `/ag-simbiosis <objetivo>` — protocolo completo: cuota → clasificar → delegar → revisar → integrar.

**Política de cuota (sobre el % semanal restante):** `normal` (≥40%) todo; `tight` (<40%) las tareas `standard` bajan a esfuerzo bajo; `critical` (<15%) solo se delega trabajo `hard` (calidad primero); `exhausted` (≤3%) nada. Si la ventana de 5 horas está agotada, se aplaza o se usa el otro pool. Si la cuota no se puede leer, falla cerrado (usa `force` para saltarlo).

**Seguridad del despacho:** modo por defecto `plan` (solo lectura); `accept-edits` es opcional; `auto` y `--dangerously-skip-permissions` no están permitidos; el agente corre con `--sandbox`; `cwd` y `add_dirs` pasan por el mismo firewall de rutas que el resto de herramientas.

**Configuración opcional:** `AGY_BIN` (ruta del binario `agy`), `AG_ROUTES_JSON` (sobrescribe modelos por nivel, p. ej. `{"hard":["gemini-4-neon-xhigh"]}`). Revisa `agy models` para calibrar qué familia es más potente en tu cuenta.

**Costo a tener en cuenta:** cada llamada a `agy` consume ~25K tokens de overhead fijo (prompt del agente), así que conviene agrupar tareas pequeñas en una sola.

## Calibración de modelos

Medición empírica sobre la misma tarea de solo lectura (`"lista los archivos .mjs de mcp-server y cuántas líneas tiene router.mjs"`, valor real: 5 archivos `.mjs` y `197` líneas en `router.mjs`) ejecutada con `agy -p ... --mode plan --sandbox --output-format json` y `allow: ls, wc, grep, head, tail`:

| Modelo | Tokens totales | Segundos (`agy`) | % Cuota (semanal / 5h) | Correcto | Observación medida |
| :--- | ---: | ---: | ---: | :---: | :--- |
| `gemini-4-neon-high` | 25,939 | 27.73 s | ~1% (19%→18%) / 2% (91%→89%) | No | Cortó en 1 turno por `denied_actions: Bash` al intentar comando compuesto. |
| `gemini-4-carbon-medium` | 35,251 (+73,081 caché) | 60.07 s | ~1% (18%→17%) / 4% (89%→85%) | No | Interpretó `--mode plan` literalmente: creó `implementation_plan.md` y pidió aprobación sin responder en `stdout`. |

*Referencia previa del smoke test:* `gemini-4-hydrogen-low` (~28K tokens, ~0.5% cuota semanal). Como `carbon-medium` consumió más tokens/tiempo y no respondió directo en `--mode plan`, se mantienen intactas las rutas `DEFAULT_ROUTES` en `mcp-server/router.mjs`.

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
