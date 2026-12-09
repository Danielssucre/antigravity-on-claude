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
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ag-bridge-v2-"));
  const bridgeDir = path.join(base, "bridge");
  const brainDir = path.join(base, "brain");
  const workspaceRoot = path.join(base, "home");

  // Fake brain artifacts
  const convDir = path.join(brainDir, "conv-001");
  fs.mkdirSync(convDir, { recursive: true });
  fs.writeFileSync(path.join(convDir, "plan.md"), "# Implementation Plan\nAll systems go.\n");
  fs.writeFileSync(path.join(convDir, ".env"), "SECRET=do-not-expose\n");
  fs.writeFileSync(path.join(convDir, "auth.json"), '{"token":"secret"}\n');
  fs.writeFileSync(path.join(convDir, "large.md"), "A".repeat(20000) + "MIDDLE" + "Z".repeat(20000));

  // Fake workspace projects & protected folders
  const projDir = path.join(workspaceRoot, "Downloads", "soberano");
  fs.mkdirSync(path.join(projDir, ".git"), { recursive: true });
  fs.writeFileSync(path.join(projDir, ".git", "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(
    path.join(projDir, ".git", "config"),
    '[remote "origin"]\n\turl = https://github.com/Danielssucre/moliendo-oro-soberano.git\n'
  );
  fs.mkdirSync(path.join(projDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(projDir, "src", "engine.py"), "def compute_gold_alpha():\n    return 42\n");
  fs.writeFileSync(path.join(projDir, ".env"), "API_KEY=top-secret\n");

  const sshDir = path.join(workspaceRoot, ".ssh");
  fs.mkdirSync(sshDir, { recursive: true });
  fs.writeFileSync(path.join(sshDir, "id_rsa"), "PRIVATE KEY");

  return { base, bridgeDir, brainDir, workspaceRoot, convDir, projDir };
}

test("1. Plugin manifests v2.0.0 (.claude-plugin/plugin.json, marketplace.json, .mcp.json) are valid and aligned", () => {
  const pluginJson = JSON.parse(fs.readFileSync(path.join(ROOT, ".claude-plugin", "plugin.json"), "utf8"));
  const marketplaceJson = JSON.parse(fs.readFileSync(path.join(ROOT, ".claude-plugin", "marketplace.json"), "utf8"));
  const mcpJson = JSON.parse(fs.readFileSync(path.join(ROOT, ".mcp.json"), "utf8"));

  assert.equal(pluginJson.name, "antigravity-bridge");
  assert.equal(pluginJson.version, "2.0.0");
  assert.equal(marketplaceJson.plugins[0].version, "2.0.0");
  assert.ok(mcpJson.mcpServers["antigravity-bridge"]);
});

test("2. WorkspaceOps v2.0: project discovery, listDir, findFiles, grepSearch, read/write/edit/move, and runCommand", async () => {
  const { base, bridgeDir, brainDir, workspaceRoot, projDir } = makeSandbox();
  try {
    const store = new BridgeStore({ bridgeDir, brainDir, workspaceRoot });

    // Discover 'soberano'
    const projects = store.workspace.listProjects({ query: "soberano" });
    assert.equal(projects.count, 1);
    assert.equal(projects.projects[0].name, "soberano");
    assert.equal(projects.projects[0].git_branch, "main");
    assert.match(projects.projects[0].git_remote, /moliendo-oro-soberano/);

    // listDir hides .ssh and .env
    const rootListing = store.workspace.listDir({ path: workspaceRoot, show_hidden: true });
    assert.ok(!rootListing.entries.some((e) => e.name === ".ssh"));

    // findFiles & grepSearch
    const found = store.workspace.findFiles({ directory: workspaceRoot, pattern: "*.py" });
    assert.equal(found.count, 1);
    assert.match(found.matches[0].path, /engine\.py$/);

    const grepped = store.workspace.grepSearch({ search_path: projDir, query: "compute_gold_alpha" });
    assert.equal(grepped.count, 1);
    assert.equal(grepped.matches[0].line, 1);

    // writeFile -> readFile -> editFile -> mkdirOrMove
    const newFile = path.join(projDir, "src", "utils.js");
    const written = store.workspace.writeFile({
      path: newFile,
      content: "export function greet(name) {\n  return `Hola ${name}`;\n}\n",
    });
    assert.equal(written.action, "created");

    const edited = store.workspace.editFile({
      path: newFile,
      target_content: "return `Hola ${name}`;",
      replacement_content: "return `Hola Soberano ${name}`;",
    });
    assert.equal(edited.replacements, 1);

    const readBack = store.workspace.readFile({ path: newFile, start_line: 1, end_line: 3 });
    assert.match(readBack.content, /2:   return `Hola Soberano \$\{name\}`;/);

    const movedFile = path.join(projDir, "src", "helpers", "utils.js");
    const moved = store.workspace.mkdirOrMove({ action: "move", path: newFile, dest_path: movedFile });
    assert.equal(moved.ok, true);
    assert.ok(fs.existsSync(movedFile));

    // runCommand
    const cmdRes = await store.workspace.runCommand({
      command: "node -e \"console.log('antigravity-v2-ok')\"",
      cwd: projDir,
    });
    assert.equal(cmdRes.ok, true);
    assert.equal(cmdRes.exit_code, 0);
    assert.match(cmdRes.stdout, /antigravity-v2-ok/);

    // writeArtifact + readArtifact roundtrip
    const art = store.writeArtifact({
      conversation_id: "claude-shared",
      filename: "audit_v2.md",
      content: "# Audit from Claude\nVerified.",
    });
    assert.equal(art.ok, true);
    const readArt = store.readArtifact({ artifact_path: "claude-shared/audit_v2.md" });
    assert.match(readArt.content, /Audit from Claude/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("3. Nemesis Security v2.0: blocks workspace escape, .ssh, .env, symlinks, and dangerous shell commands", () => {
  const { base, bridgeDir, brainDir, workspaceRoot, convDir, projDir } = makeSandbox();
  const outsideFile = path.join(base, "outside.txt");
  fs.writeFileSync(outsideFile, "OUTSIDE SECRET");
  fs.symlinkSync(outsideFile, path.join(projDir, "escape_link.txt"));
  fs.symlinkSync(outsideFile, path.join(convDir, "escape.md"));

  try {
    const store = new BridgeStore({ bridgeDir, brainDir, workspaceRoot });

    // Workspace firewall tests
    assert.throws(() => store.workspace.readFile({ path: outsideFile }), /escapes workspace root/i);
    assert.throws(() => store.workspace.readFile({ path: path.join(workspaceRoot, ".ssh", "id_rsa") }), /protected/i);
    assert.throws(() => store.workspace.readFile({ path: path.join(projDir, ".env") }), /protected/i);
    assert.throws(() => store.workspace.readFile({ path: path.join(projDir, "escape_link.txt") }), /symlink escapes/i);
    assert.throws(
      () => store.workspace.writeFile({ path: path.join(projDir, ".env.production"), content: "X=1" }),
      /protected/i
    );

    // Command firewall tests
    assert.throws(() => store.workspace.runCommand({ command: "rm -rf ~", cwd: projDir }), /blocked by safety firewall/i);
    assert.throws(
      () => store.workspace.runCommand({ command: "security find-generic-password -ga github.com", cwd: projDir }),
      /blocked by safety firewall/i
    );
    assert.throws(
      () => store.workspace.runCommand({ command: "cat ~/.ssh/id_rsa", cwd: projDir }),
      /blocked by safety firewall/i
    );

    // Brain artifact firewall + Head & Tail Guard
    assert.throws(() => store.readArtifact({ artifact_path: "conv-001/.env" }), /blocked|denied/i);
    assert.throws(() => store.readArtifact({ artifact_path: "conv-001/escape.md" }), /symlink|escapes/i);
    assert.throws(
      () => store.writeArtifact({ conversation_id: "claude-shared", filename: ".env", content: "bad" }),
      /blocked/i
    );

    const large = store.readArtifact({ artifact_path: "conv-001/large.md", max_bytes: 4096 });
    assert.equal(large.truncated, true);
    assert.match(large.content, /HEAD & TAIL GUARD/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("4. MCP Server v2.0 over stdio: exposes 22 tools, 4 resources, async command execution, zero stderr noise", async () => {
  const { base, bridgeDir, brainDir, workspaceRoot } = makeSandbox();
  try {
    const child = spawn(process.execPath, [path.join(ROOT, "mcp-server", "server.mjs")], {
      env: {
        ...process.env,
        ANTIGRAVITY_BRIDGE_DIR: bridgeDir,
        ANTIGRAVITY_BRAIN_DIR: brainDir,
        ANTIGRAVITY_WORKSPACE_ROOT: workspaceRoot,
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
    send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "antigravity_list_projects", arguments: { query: "soberano" } },
    });
    send({ jsonrpc: "2.0", id: 4, method: "resources/list" });
    child.stdin.end();

    await new Promise((resolve) => child.on("close", resolve));

    assert.equal(stderrData, "", "stdio mode must produce zero stderr noise");
    assert.equal(responses.length, 4);
    assert.equal(responses[0].result.serverInfo.version, "2.0.0");
    assert.equal(responses[1].result.tools.length, 22);
    const toolNames = responses[1].result.tools.map((t) => t.name);
    assert.ok(toolNames.includes("antigravity_quota"));
    assert.ok(toolNames.includes("antigravity_dispatch"));
    assert.ok(toolNames.includes("antigravity_snapshots"));
    assert.ok(toolNames.includes("antigravity_rollback"));

    const projPayload = JSON.parse(responses[2].result.content[0].text);
    assert.equal(projPayload.count, 1);
    assert.equal(projPayload.projects[0].name, "soberano");
    assert.equal(responses[3].result.resources.length, 4);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("5. MCP Server v2.0 over HTTP: supports BOTH Bearer header AND /mcp/<capability_token> URL auth", async () => {
  const { base, bridgeDir, brainDir, workspaceRoot } = makeSandbox();
  const store = new BridgeStore({ bridgeDir, brainDir, workspaceRoot });
  const secret = "cap_256bit_secret_token_for_claude_web";
  const server = await startHttpServer(store, { host: "127.0.0.1", port: 0, authToken: secret });

  try {
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    // Unauthenticated POST /mcp must return 401
    const unauth = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(unauth.status, 401);

    // Wrong capability URL must return 401
    const wrongCap = await fetch(`${baseUrl}/mcp/wrong-secret`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    });
    assert.equal(wrongCap.status, 401);

    // Capability URL /mcp/<secret> succeeds without extra headers!
    const capRes = await fetch(`${baseUrl}/mcp/${secret}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
    });
    assert.equal(capRes.status, 200);
    const capBody = await capRes.json();
    assert.equal(capBody.result.tools.length, 22);

    // Bearer header on /mcp also succeeds!
    const bearerRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" }),
    });
    assert.equal(bearerRes.status, 200);
  } finally {
    server.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
