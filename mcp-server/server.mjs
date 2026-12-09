#!/usr/bin/env node
import http from "node:http";
import crypto from "node:crypto";
import readline from "node:readline";
import { BridgeStore } from "./bridge-store.mjs";
import { dispatchTask, getQuota } from "./dispatch.mjs";
import { assertToolCallAllowed, filterToolsForProfile, resolveProfile } from "./profiles.mjs";

const SERVER_INFO = {
  name: "antigravity-bridge",
  version: "2.0.0",
};

const PROTOCOL_VERSION = "2024-11-05";
const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024; // 2 MB

const TOOLS = [
  {
    name: "antigravity_status",
    description:
      "Check system info, workspace root, Antigravity brain directory, active capabilities, pending tasks, and shared context counts.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_list_projects",
    description:
      "Discover all Git repositories and software projects on the user's computer (inside workspace root / $HOME), including branch, remote URL, and path. Use this FIRST when the user asks what projects they have or mentions a project name.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional substring filter by project name or path (e.g. 'soberano')." },
        max_depth: { type: "integer", minimum: 1, maximum: 4, default: 3 },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_list_dir",
    description:
      "List files and subdirectories inside any directory on the user's computer (within workspace root / $HOME), with sizes and modification times.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path (supports '~', '~/Desktop', or absolute paths).", default: "~" },
        show_hidden: { type: "boolean", default: false },
        limit: { type: "integer", minimum: 1, maximum: 500, default: 200 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_find_files",
    description:
      "Recursively search for files or folders by filename pattern (glob like '*.py' or substring like 'soberano') inside a directory.",
    inputSchema: {
      type: "object",
      properties: {
        directory: { type: "string", description: "Root directory to search within (default '~').", default: "~" },
        pattern: { type: "string", description: "Glob pattern (e.g. '*.ts', '*config*') or filename substring." },
        max_depth: { type: "integer", minimum: 1, maximum: 10, default: 5 },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_grep_search",
    description:
      "Search file contents across a project directory or file using exact text or regular expressions. Returns exact file:line matches.",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        search_path: { type: "string", description: "Directory or file path to search in (default '~').", default: "~" },
        query: { type: "string", description: "Text or regex pattern to search for." },
        is_regex: { type: "boolean", default: false },
        case_insensitive: { type: "boolean", default: true },
        file_ext: { type: "string", description: "Optional extension filter (e.g. '.py', '.ts', '.md')." },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_read_file",
    description:
      "Read any source code or text file on the user's computer (supports line ranges start_line..end_line and 1-indexed line numbers, protected by Head & Tail Guard, 16 KB by default). To save tokens, locate code with antigravity_grep_search first and read only the line range you need.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "Path to the file (supports '~/' or absolute path)." },
        start_line: { type: "integer", minimum: 1, description: "Optional 1-indexed start line." },
        end_line: { type: "integer", minimum: 1, description: "Optional 1-indexed end line (inclusive)." },
        line_numbers: { type: "boolean", default: true, description: "Prefix each line with 'N: '." },
        max_bytes: { type: "integer", minimum: 1024, maximum: 262144, default: 16384, description: "Default 16 KB to save tokens; prefer start_line/end_line or grep_search over raising it." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_write_file",
    description:
      "Create a new file, overwrite an existing file, or append content atomically on the user's computer (parent directories are created automatically).",
    inputSchema: {
      type: "object",
      required: ["path", "content"],
      properties: {
        path: { type: "string", description: "Target file path (supports '~/' or absolute path)." },
        content: { type: "string", description: "Full file text content to write or append." },
        overwrite: { type: "boolean", default: true, description: "Allow overwriting if the file already exists." },
        append: { type: "boolean", default: false, description: "Append to the end of the file (set overwrite=false when true)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_edit_file",
    description:
      "Perform a surgical exact replacement inside an existing file (replaces target_content with replacement_content without rewriting the entire file by hand).",
    inputSchema: {
      type: "object",
      required: ["path", "target_content", "replacement_content"],
      properties: {
        path: { type: "string", description: "Target file path to edit." },
        target_content: { type: "string", description: "Exact existing substring/lines to find and replace." },
        replacement_content: { type: "string", description: "New text to replace target_content with." },
        allow_multiple: { type: "boolean", default: false, description: "Replace all occurrences if multiple exist." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_mkdir_or_move",
    description: "Create a directory recursively (action='mkdir') or move/rename a file or directory safely (action='move').",
    inputSchema: {
      type: "object",
      required: ["action", "path"],
      properties: {
        action: { type: "string", enum: ["mkdir", "move"] },
        path: { type: "string", description: "Directory to create (for mkdir) or source path (for move)." },
        dest_path: { type: "string", description: "Destination path (required when action='move')." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_run_command",
    description:
      "Execute a shell command (git, npm, node, python3, pytest, ls, etc.) in a specified working directory on the user's Mac and return exit_code, stdout, and stderr.",
    inputSchema: {
      type: "object",
      required: ["command"],
      properties: {
        command: { type: "string", description: "Shell command line to run in zsh." },
        cwd: { type: "string", description: "Working directory for the command (default '~').", default: "~" },
        timeout_ms: { type: "integer", minimum: 500, maximum: 60000, default: 15000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_list_artifacts",
    description:
      "List recent readable artifacts (.md, .txt, .json, .yaml) from Antigravity's local brain directory.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string", description: "Optional specific Antigravity conversation UUID." },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 25 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_read_artifact",
    description: "Read a specific Antigravity artifact safely from ~/.gemini/antigravity/brain/.",
    inputSchema: {
      type: "object",
      required: ["artifact_path"],
      properties: {
        artifact_path: {
          type: "string",
          description: "Relative path returned by antigravity_list_artifacts (format: <conversation_id>/<filename>).",
        },
        max_bytes: { type: "integer", minimum: 1024, maximum: 131072, default: 32768 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_write_artifact",
    description:
      "Create or update an artifact (.md, .txt, .json, .yaml) directly inside Antigravity's brain directory so it is immediately visible in Antigravity.",
    inputSchema: {
      type: "object",
      required: ["filename", "content"],
      properties: {
        conversation_id: {
          type: "string",
          default: "claude-shared",
          description: "Target conversation ID folder (defaults to 'claude-shared').",
        },
        filename: { type: "string", description: "Artifact filename (e.g. 'architecture_plan.md')." },
        content: { type: "string", description: "Markdown/JSON/YAML content." },
        overwrite: { type: "boolean", default: true },
      },
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_send_task",
    description: "Send a structured task or delegation request from Claude to Antigravity (or vice versa).",
    inputSchema: {
      type: "object",
      required: ["title", "prompt"],
      properties: {
        title: { type: "string", description: "Short summary title for the task (max 200 chars)." },
        prompt: { type: "string", description: "Full technical instructions, acceptance criteria, or questions." },
        sender: { type: "string", enum: ["claude", "antigravity"], default: "claude" },
        recipient: { type: "string", enum: ["antigravity", "claude"], default: "antigravity" },
        priority: { type: "string", enum: ["low", "normal", "high", "urgent"], default: "normal" },
        workspace: { type: "string", description: "Optional target workspace path." },
        files: { type: "array", items: { type: "string" } },
        metadata: { type: "object" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_list_tasks",
    description: "List tasks in the Antigravity <-> Claude bridge queue. By default returns a COMPACT one-line view per task (id, title, status, worker, model, tokens, short preview) to save tokens. Pass task_id to get one task, and detail: \"full\" only when you need the whole prompt/result.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["pending", "in_progress", "completed", "failed"] },
        recipient: { type: "string", enum: ["antigravity", "claude"] },
        sender: { type: "string", enum: ["claude", "antigravity"] },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 10 },
        task_id: { type: "string", description: "Return only this task." },
        detail: { type: "string", enum: ["compact", "full"], default: "compact", description: "compact (default) = short preview; full = complete prompt and result." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_complete_task",
    description: "Update a task status (in_progress, completed, or failed) and attach result summary and verification output.",
    inputSchema: {
      type: "object",
      required: ["task_id", "summary"],
      properties: {
        task_id: { type: "string" },
        status: { type: "string", enum: ["in_progress", "completed", "failed"], default: "completed" },
        summary: { type: "string" },
        modified_files: { type: "array", items: { type: "string" } },
        verification: { type: "string" },
        completed_by: { type: "string", enum: ["antigravity", "claude"], default: "antigravity" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_share_context",
    description: "Publish a named context snapshot to shared memory accessible by both Claude and Antigravity.",
    inputSchema: {
      type: "object",
      required: ["key", "content"],
      properties: {
        key: { type: "string" },
        content: { type: "string" },
        author: { type: "string", enum: ["claude", "antigravity"], default: "claude" },
        tags: { type: "array", items: { type: "string" } },
      },
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_read_context",
    description: "Read a specific shared context key, or omit 'key' to list all available shared context keys.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_quota",
    description:
      "Read the real Antigravity quota (via `agy usage`: Gemini and Claude/GPT pools, weekly and 5-hour windows) and preview, for each complexity level (bulk/standard/hard), whether delegating is advisable and with which model. Call this BEFORE delegating to save both Claude and Antigravity tokens.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_dispatch",
    description:
      "Delegate a task to a worker with quota-aware routing: a free Hermes model (non-sensitive data only) and/or an Antigravity agent (`agy -p`). Claude decides the route from the user's request via worker/sensitivity/complexity. Checks quota first and may refuse (keep_local/defer) to protect scarce tokens. Creates a task in the bus, stores the full output on disk and returns only a short digest. Use for high-volume/low-judgment work (repo exploration, drafts, boilerplate); keep decisions and final review in Claude. Each call has ~25K tokens of agent overhead, so batch small tasks together.",
    inputSchema: {
      type: "object",
      required: ["title", "prompt"],
      properties: {
        title: { type: "string", description: "Short task title (max 200 chars)." },
        prompt: {
          type: "string",
          description: "Self-contained instructions with acceptance criteria. Pass file paths, not file contents.",
        },
        complexity: {
          type: "string",
          enum: ["bulk", "standard", "hard"],
          default: "standard",
          description: "bulk = volume/low judgment (cheap model); standard = normal; hard = high-stakes, strongest model.",
        },
        cwd: { type: "string", description: "Project directory for the agent (default '~').", default: "~" },
        mode: {
          type: "string",
          enum: ["plan", "accept-edits"],
          default: "plan",
          description: "plan = read-only analysis (default). accept-edits lets the agent edit files. 'auto' is not allowed.",
        },
        model: { type: "string", description: "Optional explicit model id (see `agy models`); overrides routing." },
        force: { type: "boolean", default: false, description: "Bypass quota-pressure policy (not an exhausted pool)." },
        wait: { type: "boolean", default: true, description: "false = return immediately with task_id; poll antigravity_list_tasks." },
        timeout_s: { type: "integer", minimum: 10, maximum: 900, default: 240 },
        max_digest_chars: { type: "integer", minimum: 500, maximum: 20000, default: 4000 },
        add_dirs: { type: "array", items: { type: "string" }, description: "Extra directories the agent may access." },
        worker: {
          type: "string",
          enum: ["auto", "hermes", "antigravity"],
          default: "auto",
          description:
            "Who works. 'auto' (default) = Antigravity. With sensitivity 'public' (and not 'hard') a free Hermes model is only a BACKUP, used if Antigravity cannot take the task (quota) or fails. 'hermes' = explicit choice of a different harness/model (Hermes first, Antigravity as backup); requires sensitivity 'public'. 'antigravity' = Antigravity only.",
        },
        sensitivity: {
          type: "string",
          enum: ["private", "public"],
          default: "private",
          description:
            "'private' (default) = data must NOT leave to free third-party models (personal, medical, financial, proprietary code). 'public' = non-sensitive material (e.g. public repos); only then may a free Hermes model see it.",
        },
        escalate: { type: "boolean", default: true, description: "Allow the backup worker: Hermes after Antigravity (public data only, not 'hard'), or Antigravity after an explicit Hermes (subject to quota)." },
        hermes_model: { type: "string", description: "Optional Hermes model id (default upstage/solar-mini-4-5:free, provider nous)." },
        hermes_toolsets: {
          type: "array",
          items: { type: "string" },
          description: "Hermes toolsets (default ['file','terminal']). Hermes one-shot auto-approves everything; in mode 'plan' file changes are detected via git status and reported as failure.",
        },
        allow_commands: {
          type: "array",
          items: { type: "string" },
          description:
            "Extra shell command NAMES the headless agent may run (e.g. ['node','git']). Defaults to read-only: ls, wc, grep, head, tail. Headless agy cannot ask for permission: anything not allowed is auto-denied and the agent returns an empty response (reported as EMPTY_RESPONSE with denied_actions). Dangerous commands (rm, sudo, curl, sh...) are rejected.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_snapshots",
    description:
      "List recent pre-mutation file snapshots (action='list', compact view up to 20) or show a unified line-by-line diff (clipped to 8 KB) between a snapshot backup and the current file (action='diff').",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "diff"], default: "list" },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 20 },
        snap_id: { type: "string", description: "Snapshot ID (required when action='diff')." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_rollback",
    description:
      "Restore files to their state before a snapshot and delete files that did not exist before. Defaults to dry_run=true (preview only). When dry_run=false, creates a pre-rollback snapshot first (reversible) and refuses if files changed since the snapshot unless force=true.",
    inputSchema: {
      type: "object",
      required: ["snap_id"],
      properties: {
        snap_id: { type: "string", description: "Snapshot ID to roll back." },
        dry_run: { type: "boolean", default: true, description: "Preview rollback without modifying files (default true)." },
        force: { type: "boolean", default: false, description: "Override conflict refusal if current files changed after the snapshot." },
      },
      additionalProperties: false,
    },
  },
];

const KNOWN_TOOL_NAMES = new Set(TOOLS.map((t) => t.name));

const RESOURCES = [
  {
    uri: "bridge://status",
    name: "Antigravity Bridge v2.0 Status",
    description: "Live status summary of the Antigravity <-> Claude v2.0 runtime.",
    mimeType: "application/json",
  },
  {
    uri: "bridge://projects",
    name: "Discovered Local Projects",
    description: "All Git repositories and projects discovered inside the user's workspace root.",
    mimeType: "application/json",
  },
  {
    uri: "bridge://tasks/pending",
    name: "Pending Bridge Tasks",
    description: "All currently pending tasks across Claude and Antigravity.",
    mimeType: "application/json",
  },
  {
    uri: "bridge://context/index",
    name: "Shared Context Index",
    description: "Index of all shared context keys published by Claude or Antigravity.",
    mimeType: "application/json",
  },
];

function safeTokenMatch(expected, actual) {
  if (!expected || !actual) return false;
  const a = Buffer.from(String(expected), "utf8");
  const b = Buffer.from(String(actual), "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function createRequestHandler(store, options = {}) {
  const getProfile = () =>
    options.profile !== undefined ? resolveProfile(options.profile) : store.profile;

  return async function handleRpcMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return {
        jsonrpc: "2.0",
        id: msg?.id ?? null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 Request" },
      };
    }

    if (msg.id === undefined) {
      return null;
    }

    const { id, method, params = {} } = msg;

    try {
      if (method === "initialize") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: SERVER_INFO,
          },
        };
      }

      if (method === "ping") {
        return { jsonrpc: "2.0", id, result: {} };
      }

      if (method === "tools/list") {
        return { jsonrpc: "2.0", id, result: { tools: filterToolsForProfile(TOOLS, getProfile()) } };
      }

      if (method === "tools/call") {
        const toolName = params?.name;
        const args = params?.arguments || {};

        if (!KNOWN_TOOL_NAMES.has(toolName)) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Unknown tool: ${toolName}` },
          };
        }

        const profile = getProfile();
        assertToolCallAllowed(toolName, args, profile);

        let payload;

        switch (toolName) {
          case "antigravity_status":
            payload = { ...store.getStatus(), profile };
            break;
          case "antigravity_list_projects":
            payload = store.workspace.listProjects(args);
            break;
          case "antigravity_list_dir":
            payload = store.workspace.listDir(args);
            break;
          case "antigravity_find_files":
            payload = store.workspace.findFiles(args);
            break;
          case "antigravity_grep_search":
            payload = store.workspace.grepSearch(args);
            break;
          case "antigravity_read_file":
            payload = store.workspace.readFile(args);
            break;
          case "antigravity_write_file":
            payload = store.workspace.writeFile(args);
            break;
          case "antigravity_edit_file":
            payload = store.workspace.editFile(args);
            break;
          case "antigravity_mkdir_or_move":
            payload = store.workspace.mkdirOrMove(args);
            break;
          case "antigravity_run_command":
            payload = await store.workspace.runCommand(args);
            break;
          case "antigravity_list_artifacts":
            payload = store.listArtifacts(args);
            break;
          case "antigravity_read_artifact":
            payload = store.readArtifact(args);
            break;
          case "antigravity_write_artifact":
            payload = store.writeArtifact(args);
            break;
          case "antigravity_send_task":
            payload = store.sendTask(args);
            break;
          case "antigravity_list_tasks":
            payload = listTasksView(store, args);
            break;
          case "antigravity_complete_task":
            payload = store.completeTask(args);
            break;
          case "antigravity_share_context":
            payload = store.shareContext(args);
            break;
          case "antigravity_read_context":
            payload = store.readContext(args.key);
            break;
          case "antigravity_quota":
            payload = await getQuota();
            break;
          case "antigravity_dispatch":
            payload = await dispatchTask(store, args);
            break;
          case "antigravity_snapshots": {
            const action = args.action || "list";
            if (action === "list") {
              payload = store.snapshots.list({ limit: args.limit });
            } else if (action === "diff") {
              payload = store.snapshots.diff({ snap_id: args.snap_id });
            } else {
              throw new Error(`Invalid action for antigravity_snapshots: ${action}. Expected 'list' or 'diff'`);
            }
            break;
          }
          case "antigravity_rollback":
            payload = store.snapshots.rollback({
              snap_id: args.snap_id,
              dry_run: args.dry_run !== undefined ? Boolean(args.dry_run) : true,
              force: Boolean(args.force),
            });
            break;
          default:
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32601, message: `Unknown tool: ${toolName}` },
            };
        }

        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
            isError: false,
          },
        };
      }

      if (method === "resources/list") {
        return { jsonrpc: "2.0", id, result: { resources: RESOURCES } };
      }

      if (method === "resources/read") {
        const uri = params?.uri;
        let data;
        if (uri === "bridge://status") {
          data = store.getStatus();
        } else if (uri === "bridge://projects") {
          data = store.workspace.listProjects({});
        } else if (uri === "bridge://tasks/pending") {
          data = store.listTasks({ status: "pending" });
        } else if (uri === "bridge://context/index") {
          data = store.listContextKeys();
        } else {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32002, message: `Resource not found: ${uri}` },
          };
        }

        return {
          jsonrpc: "2.0",
          id,
          result: {
            contents: [
              {
                uri,
                mimeType: "application/json",
                text: JSON.stringify(data, null, 2),
              },
            ],
          },
        };
      }

      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (err) {
      if (method === "tools/call") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ error: err.message }, null, 2) }],
            isError: true,
          },
        };
      }
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: err.message || "Internal error" },
      };
    }
  };
}

function startStdioServer(store) {
  const handleRpc = createRequestHandler(store);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        }) + "\n"
      );
      return;
    }

    const response = await handleRpc(parsed);
    if (response !== null) {
      process.stdout.write(JSON.stringify(response) + "\n");
    }
  });
}

export function startHttpServer(
  store,
  { host = "127.0.0.1", port = 8787, authToken = process.env.BRIDGE_AUTH_TOKEN || "" } = {}
) {
  const handleRpc = createRequestHandler(store);

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", `http://${host}:${port}`);

    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "GET" && url.pathname === "/health") {
      const status = store.getStatus();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: status.ok, version: status.version, timestamp: status.timestamp }));
      return;
    }

    // Match either /mcp or /mcp/<capability_token>
    const isExactMcp = url.pathname === "/mcp";
    const pathToken = url.pathname.startsWith("/mcp/") ? url.pathname.slice("/mcp/".length) : "";
    const isMcpRoute = isExactMcp || Boolean(pathToken);

    if (!isMcpRoute) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found. Use POST /mcp or GET /health" }));
      return;
    }

    if (authToken) {
      const authHeader = req.headers.authorization || "";
      const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : "";
      const authorized = safeTokenMatch(authToken, bearerToken) || safeTokenMatch(authToken, pathToken);
      if (!authorized) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
    }

    if (req.method === "GET") {
      res.writeHead(405, { "Content-Type": "application/json", Allow: "POST, OPTIONS" });
      res.end(JSON.stringify({ error: "Method Not Allowed. Use POST /mcp for JSON-RPC 2.0." }));
      return;
    }

    if (req.method === "POST") {
      const chunks = [];
      let total = 0;

      req.on("data", (chunk) => {
        total += chunk.length;
        if (total > MAX_HTTP_BODY_BYTES) {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Payload too large" }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });

      req.on("end", async () => {
        if (res.writableEnded) return;
        let parsed;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: "Parse error" },
            })
          );
          return;
        }

        const response = await handleRpc(parsed);
        if (response === null) {
          res.writeHead(202);
          res.end();
          return;
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(response));
      });
      return;
    }

    res.writeHead(405, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Method Not Allowed" }));
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const store = new BridgeStore();

  if (args.includes("--http")) {
    const portIdx = args.indexOf("--port");
    const hostIdx = args.indexOf("--host");
    const port = portIdx !== -1 ? Number(args[portIdx + 1]) : Number(process.env.BRIDGE_PORT || 8787);
    const host = hostIdx !== -1 ? args[hostIdx + 1] : process.env.BRIDGE_HOST || "127.0.0.1";
    const authToken = process.env.BRIDGE_AUTH_TOKEN || "";

    startHttpServer(store, { host, port, authToken })
      .then(() => {
        const suffix = authToken ? "/mcp/<secret>" : "/mcp";
        process.stderr.write(`[antigravity-bridge v2.0] HTTP MCP server listening on http://${host}:${port}${suffix}\n`);
      })
      .catch((err) => {
        process.stderr.write(`[antigravity-bridge v2.0] Failed to start HTTP server: ${err.message}\n`);
        process.exit(1);
      });
  } else {
    startStdioServer(store);
  }
}


// --- Vistas compactas (ahorro de tokens) ---
const PREVIEW_CHARS = 240;
function clip(text, n = PREVIEW_CHARS) {
  if (text == null) return null;
  const t = String(text).replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
}
export function compactTask(task) {
  const m = task.metadata || {};
  const r = task.result || {};
  let v = {};
  try { v = typeof r.verification === "string" ? JSON.parse(r.verification) : (r.verification || {}); } catch { v = {}; }
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    worker: m.worker ?? null,
    model: m.model ?? null,
    complexity: m.complexity ?? null,
    tokens: v?.usage?.total_tokens ?? null,
    seconds: v?.duration_seconds ?? null,
    updated_at: task.updated_at,
    preview: clip(r.summary ?? task.prompt),
    output_path: v?.output_path ?? null,
  };
}
export function listTasksView(store, args = {}) {
  const { task_id, detail = "compact", ...filters } = args || {};
  if (detail !== "compact" && detail !== "full") throw new Error("Invalid detail: " + detail);
  if (task_id) {
    const task = store.getTask(task_id);
    return detail === "full" ? task : compactTask(task);
  }
  const tasks = store.listTasks({ limit: 10, ...filters });
  return detail === "full" ? tasks : tasks.map(compactTask);
}
