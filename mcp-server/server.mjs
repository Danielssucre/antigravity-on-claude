#!/usr/bin/env node
import http from "node:http";
import readline from "node:readline";
import { BridgeStore } from "./bridge-store.mjs";

const SERVER_INFO = {
  name: "antigravity-bridge",
  version: "1.0.0",
};

const PROTOCOL_VERSION = "2024-11-05";
const MAX_HTTP_BODY_BYTES = 1024 * 1024; // 1 MB

const TOOLS = [
  {
    name: "antigravity_status",
    description:
      "Check health and status of the Antigravity <-> Claude bridge, pending task counts, shared context keys, and whether the local Antigravity brain directory is detected.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_send_task",
    description:
      "Send a structured task or delegation request from Claude to Antigravity (or vice versa). Persists atomically to the shared bridge queue.",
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
        files: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of relevant file paths.",
        },
        metadata: { type: "object", description: "Optional arbitrary JSON metadata." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_list_tasks",
    description: "List tasks in the Antigravity <-> Claude bridge queue, optionally filtered by status, recipient, or sender.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["pending", "in_progress", "completed", "failed"] },
        recipient: { type: "string", enum: ["antigravity", "claude"] },
        sender: { type: "string", enum: ["claude", "antigravity"] },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_complete_task",
    description: "Update a task status (in_progress, completed, or failed) and attach result summary, modified files, and verification output.",
    inputSchema: {
      type: "object",
      required: ["task_id", "summary"],
      properties: {
        task_id: { type: "string", description: "Task identifier returned by antigravity_send_task." },
        status: { type: "string", enum: ["in_progress", "completed", "failed"], default: "completed" },
        summary: { type: "string", description: "Execution summary or error report." },
        modified_files: { type: "array", items: { type: "string" } },
        verification: { type: "string", description: "Command output or test evidence proving completion." },
        completed_by: { type: "string", enum: ["antigravity", "claude"], default: "antigravity" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_share_context",
    description:
      "Publish a named context snapshot (architecture spec, review findings, API contract, or diff) to shared memory accessible by both Claude and Antigravity.",
    inputSchema: {
      type: "object",
      required: ["key", "content"],
      properties: {
        key: { type: "string", description: "Safe identifier (alphanumeric, dot, underscore, hyphen)." },
        content: { type: "string", description: "Markdown, JSON, or plain-text content to share." },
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
        key: { type: "string", description: "Optional context key to read. Omit to list all keys." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "antigravity_list_artifacts",
    description:
      "List recent readable artifacts (.md, .txt, .json, .yaml) from Antigravity's local brain directory so Claude can inspect Antigravity plans and walkthroughs.",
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
    description:
      "Read a specific Antigravity artifact safely (path-traversal protected, Head & Tail Guard capped at 32 KB default).",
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
];

const RESOURCES = [
  {
    uri: "bridge://status",
    name: "Antigravity Bridge Status",
    description: "Live status summary of the Antigravity <-> Claude bridge.",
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

export function createRequestHandler(store) {
  return function handleRpcMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return {
        jsonrpc: "2.0",
        id: msg?.id ?? null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 Request" },
      };
    }

    // Notifications (no id) do not receive a JSON-RPC response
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
        return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
      }

      if (method === "tools/call") {
        const toolName = params?.name;
        const args = params?.arguments || {};
        let payload;

        switch (toolName) {
          case "antigravity_status":
            payload = store.getStatus();
            break;
          case "antigravity_send_task":
            payload = store.sendTask(args);
            break;
          case "antigravity_list_tasks":
            payload = store.listTasks(args);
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
          case "antigravity_list_artifacts":
            payload = store.listArtifacts(args);
            break;
          case "antigravity_read_artifact":
            payload = store.readArtifact(args);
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

  rl.on("line", (line) => {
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

    const response = handleRpc(parsed);
    if (response !== null) {
      process.stdout.write(JSON.stringify(response) + "\n");
    }
  });
}

export function startHttpServer(store, { host = "127.0.0.1", port = 8787, authToken = process.env.BRIDGE_AUTH_TOKEN || "" } = {}) {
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
      res.end(JSON.stringify(status));
      return;
    }

    if (req.method === "GET" && url.pathname === "/mcp") {
      res.writeHead(405, { "Content-Type": "application/json", Allow: "POST, OPTIONS" });
      res.end(JSON.stringify({ error: "Method Not Allowed. Use POST /mcp for JSON-RPC 2.0." }));
      return;
    }

    if (authToken) {
      const authHeader = req.headers.authorization || "";
      if (authHeader !== `Bearer ${authToken}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
    }

    if (req.method === "POST" && url.pathname === "/mcp") {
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

      req.on("end", () => {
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

        const response = handleRpc(parsed);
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

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found. Use POST /mcp or GET /health" }));
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

// CLI entrypoint
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const store = new BridgeStore();

  if (args.includes("--http")) {
    const portIdx = args.indexOf("--port");
    const hostIdx = args.indexOf("--host");
    const port = portIdx !== -1 ? Number(args[portIdx + 1]) : Number(process.env.BRIDGE_PORT || 8787);
    const host = hostIdx !== -1 ? args[hostIdx + 1] : process.env.BRIDGE_HOST || "127.0.0.1";

    startHttpServer(store, { host, port })
      .then(() => {
        process.stderr.write(`[antigravity-bridge] HTTP MCP server listening on http://${host}:${port}/mcp\n`);
      })
      .catch((err) => {
        process.stderr.write(`[antigravity-bridge] Failed to start HTTP server: ${err.message}\n`);
        process.exit(1);
      });
  } else {
    startStdioServer(store);
  }
}
