# Antigravity on Claude (`antigravity-bridge`)

Plugin nativo de **Claude** (compatible con **Claude.ai Plugins**, **Claude Code** y **Claude Desktop**) + **Servidor MCP de doble transporte (stdio y HTTP)** sin dependencias externas (`Node.js >= 18`), diseñado para conectar bidireccionalmente a **Claude** con **Antigravity** a costo **$0.00 USD**.

## Qué resuelve

- **Cola bidireccional de tareas (`antigravity_send_task`, `antigravity_list_tasks`, `antigravity_complete_task`)**: Claude delega tareas técnicas con criterios de aceptación a Antigravity (y viceversa) con persistencia atómica en `~/.antigravity-claude-bridge/`.
- **Memoria de contexto compartida (`antigravity_share_context`, `antigravity_read_context`)**: Especificaciones, contratos de API, decisiones arquitectónicas o diffs compartidos sin copiar y pegar entre ventanas.
- **Lectura segura de artefactos de Antigravity (`antigravity_list_artifacts`, `antigravity_read_artifact`)**: Claude puede inspeccionar directamente planes y walkthroughs (`.md`, `.json`, `.yaml`) de `~/.gemini/antigravity/brain/` con protección contra *path traversal*, bloqueo de symlinks y archivos sensibles (`.env`, `auth.json`), y *Head & Tail Guard* (32 KB por defecto).
- **Skill y Slash Commands nativos de Claude**: `/ag-send`, `/ag-sync`, `/ag-status` y el skill `antigravity-bridge`.

## Estructura del Plugin

```text
antigravity-on-claude/
├── .claude-plugin/
│   ├── plugin.json          # Manifiesto oficial del plugin de Claude
│   └── marketplace.json     # Manifiesto de marketplace (importación directa por GitHub)
├── .github/workflows/
│   └── ci.yml               # CI automático en GitHub Actions (Node 20 & 22)
├── .mcp.json                # Registro automático del servidor MCP local (stdio)
├── mcp-server/
│   ├── server.mjs           # Servidor MCP JSON-RPC 2.0 (stdio + --http)
│   └── bridge-store.mjs     # Almacenamiento atómico + lector seguro de artefactos
├── skills/
│   └── antigravity-bridge/
│       └── SKILL.md         # Skill de colaboración Claude <-> Antigravity
├── commands/
│   ├── ag-send.md           # Comando /ag-send
│   ├── ag-sync.md           # Comando /ag-sync
│   └── ag-status.md         # Comando /ag-status
├── scripts/
│   └── antigravity-cli.mjs  # CLI complementario para Antigravity / terminal
└── tests/
    └── bridge.test.mjs      # Suite E2E y pruebas de seguridad
```

## Instalación y Conexión

### 1. En Claude.ai (Plugins → "Agregar ⌄")
1. En **claude.ai → Plugins → Agregar ⌄**, importa el repositorio `Danielssucre/antigravity-on-claude` (Claude detecta `.claude-plugin/marketplace.json` y `.claude-plugin/plugin.json`).
3. Si usas **Claude.ai Web** como conector remoto MCP, levanta el servidor en modo HTTP con token:
   ```bash
   BRIDGE_AUTH_TOKEN="tu-token-seguro" node mcp-server/server.mjs --http --port 8787
   ```
   y expón `http://127.0.0.1:8787/mcp` mediante tu túnel HTTPS (p. ej., Cloudflare Tunnel) en **Agregar → Conector personalizado**.

### 2. En Claude Code (Local)
```bash
claude --plugin-dir /Users/danielsuarezsucre/Downloads/plugin1
```
O añade el directorio como marketplace local desde `/plugin`.

### 3. En Claude Desktop (`claude_desktop_config.json`)
```json
{
  "mcpServers": {
    "antigravity-bridge": {
      "command": "node",
      "args": ["/Users/danielsuarezsucre/Downloads/plugin1/mcp-server/server.mjs"]
    }
  }
}
```

### 4. Desde Antigravity / Terminal
```bash
# Ver estado del puente
node scripts/antigravity-cli.mjs status

# Leer tareas enviadas por Claude
node scripts/antigravity-cli.mjs inbox --recipient antigravity --status pending

# Completar una tarea con evidencia
node scripts/antigravity-cli.mjs complete --id <task_id> --summary "Hecho" --verification "npm test OK"

# Enviar una tarea de Antigravity hacia Claude
node scripts/antigravity-cli.mjs send --title "Revisar arquitectura" --prompt "Audita el diseño en src/"
```

## Verificación (Tests)

```bash
npm test
```
