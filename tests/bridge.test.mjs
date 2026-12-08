import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { BridgeStore } from "../mcp-server/bridge-store.mjs";
import { startHttpServer } from "../mcp-server/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function makeSandbox() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ag-bridge-test-"));
  const bridgeDir = path.join(base, "bridge");
  const brainDir = path.join(base, "brain");
  const convDir = path.join(brainDir, "conv-001");
  fs.mkdirSync(convDir, { recursive: true });
  fs.writeFileSync(path.join(convDir, "plan.md"), "# Implementation Plan\nAll systems go.\n");
  fs.writeFileSync(path.join(convDir, ".env"), "SECRET=do-not-expose\n");
  fs.writeFileSync(path.join(convDir, "auth.json"), '{"token":"secret"}\n');
  fs.writeFileSync(path.join(convDir, "large.md"), "A".repeat(20000) + "MIDDLE" + "Z".repeat(20000));
  return { base, bridgeDir, brainDir, convDir };
}

test("1. Plugin manifests (.claude-plugin/plugin.json, marketplace.json, .mcp.json) are valid JSON and aligned", () => {
  const pluginJson = JSON.parse(fs.readFileSync(path.join(ROOT, ".claude-plugin", "plugin.json"), "utf8"));
  const marketplaceJson = JSON.parse(fs.readFileSync(path.join(ROOT, ".claude-plugin", "marketplace.json"), "utf8"));
  const mcpJson = JSON.parse(fs.readFileSync(path.join(ROOT, ".mcp.json"), "utf8"));

  assert.equal(pluginJson.name, "antigravity-bridge");
  assert.equal(marketplaceJson.plugins[0].name, "antigravity-bridge");
  assert.ok(mcpJson.mcpServers["antigravity-bridge"]);
  assert.equal(mcpJson.mcpServers["antigravity-bridge"].command, "node");
});

test("2. BridgeStore CRUD: send, list, complete task, and shared context", () => {
  const { base, bridgeDir, brainDir } = makeSandbox();
  try {
    const store = new BridgeStore({ bridgeDir, brainDir });
    const created = store.sendTask({
      title: "Implement auth middleware",
      prompt: "Add JWT validation and unit tests",
      sender: "claude",
      recipient: "antigravity",
      priority: "high",
      workspace: "/tmp/demo",
      files: ["src/auth.mjs"],
    });

    assert.equal(created.status, "pending");
    assert.equal(created.recipient, "antigravity");

    const pending = store.listTasks({ status: "pending", recipient: "antigravity" });
    assert.equal(pending.length, 1);
    assert.equal(pending[0].id, created.id);

    const done = store.completeTask({
      task_id: created.id,
      status: "completed",
      summary: "Implemented and verified",
      modified_files: ["src/auth.mjs"],
      verification: "npm test -> 12/12 passed",
      completed_by: "antigravity",
    });
    assert.equal(done.status, "completed");
    assert.equal(done.result.completed_by, "antigravity");

    store.shareContext({
      key: "arch-v1",
      content: "## Architecture\nZero-dependency MCP bridge.",
      author: "claude",
      tags: ["architecture"],
    });
    const ctx = store.readContext("arch-v1");
    assert.match(ctx.content, /Zero-dependency MCP bridge/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("3. Nemesis Security: blocks path traversal, symlink escape, and secret files; enforces Head & Tail Guard", () => {
  const { base, bridgeDir, brainDir, convDir } = makeSandbox();
  const outsideFile = path.join(base, "outside.md");
  fs.writeFileSync(outsideFile, "OUTSIDE SECRET");
  fs.symlinkSync(outsideFile, path.join(convDir, "escape.md"));

  try {
    const store = new BridgeStore({ bridgeDir, brainDir });

    const artifacts = store.listArtifacts({ limit: 20 });
    const names = artifacts.map((a) => a.filename);
    assert.ok(names.includes("plan.md"));
    assert.ok(!names.includes(".env"), ".env must never be listed");
    assert.ok(!names.includes("auth.json"), "auth.json must never be listed");
    assert.ok(!names.includes("escape.md"), "escaped symlink must never be listed");

    assert.throws(() => store.readArtifact({ artifact_path: "../outside.md" }), /forbidden|denied/i);
    assert.throws(() => store.readArtifact({ artifact_path: "/etc/passwd" }), /forbidden|denied/i);
    assert.throws(() => store.readArtifact({ artifact_path: "conv-001/.env" }), /blocked|denied/i);
    assert.throws(() => store.readArtifact({ artifact_path: "conv-001/auth.json" }), /blocked|denied/i);
    assert.throws(() => store.readArtifact({ artifact_path: "conv-001/escape.md" }), /symlink|escapes/i);

    const large = store.readArtifact({ artifact_path: "conv-001/large.md", max_bytes: 4096 });
    assert.equal(large.truncated, true);
    assert.match(large.content, /HEAD & TAIL GUARD/);
    assert.ok(large.content.startsWith("AAAA"));
    assert.ok(large.content.endsWith("ZZZZ"));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("4. MCP Server over stdio: initialize, tools/list, tools/call, resources/read", async () => {
  const { base, bridgeDir, brainDir } = makeSandbox();
  try {
    const child = spawn(process.execPath, [path.join(ROOT, "mcp-server", "server.mjs")], {
      env: {
        ...process.env,
        ANTIGRAVITY_BRIDGE_DIR: bridgeDir,
        ANTIGRAVITY_BRAIN_DIR: brainDir,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stderrData = "";
    child.stderr.on("data", (d) => {
      stderrData += d.toString("utf8");
    });

    const responses = [];
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (line.trim()) responses.push(JSON.parse(line));
      }
    });

    const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");

    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "antigravity_status", arguments: {} } });
    send({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "antigravity_read_artifact", arguments: { artifact_path: "conv-001/plan.md" } },
    });
    send({ jsonrpc: "2.0", id: 5, method: "resources/read", params: { uri: "bridge://status" } });
    child.stdin.end();

    await new Promise((resolve) => child.on("close", resolve));

    assert.equal(stderrData, "", "stdio mode must produce zero stderr noise");
    assert.equal(responses.length, 5);
    assert.equal(responses[0].result.serverInfo.name, "antigravity-bridge");
    assert.equal(responses[1].result.tools.length, 8);

    const statusPayload = JSON.parse(responses[2].result.content[0].text);
    assert.equal(statusPayload.ok, true);
    assert.equal(statusPayload.antigravity_brain_detected, true);

    const artifactPayload = JSON.parse(responses[3].result.content[0].text);
    assert.match(artifactPayload.content, /Implementation Plan/);

    const resourcePayload = JSON.parse(responses[4].result.contents[0].text);
    assert.equal(resourcePayload.ok, true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("5. MCP Server over HTTP (--http): enforces Bearer auth and responds to /health and POST /mcp", async () => {
  const { base, bridgeDir, brainDir } = makeSandbox();
  const store = new BridgeStore({ bridgeDir, brainDir });
  const server = await startHttpServer(store, { host: "127.0.0.1", port: 0, authToken: "secret-test-token" });

  try {
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);

    const unauthRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(unauthRes.status, 401);

    const authRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer secret-test-token",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    assert.equal(authRes.status, 200);
    const body = await authRes.json();
    assert.equal(body.result.tools.length, 8);
  } finally {
    server.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
