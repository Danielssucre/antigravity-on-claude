# Antigravity on Claude v2.0 (`antigravity-bridge`)

**Runtime completo de Antigravity IDE dentro de Claude** (compatible con **Claude.ai Plugins**, **Claude Code** y **Claude Desktop**) + **Servidor MCP v2.0 de doble transporte (`stdio` y `--http`)** con **0 dependencias externas** (`Node.js >= 18`), costo **$0.00 USD**.

## 18 Herramientas MCP (`antigravity_*`)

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
