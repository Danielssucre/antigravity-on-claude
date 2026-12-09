import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BridgeStore } from "../mcp-server/bridge-store.mjs";
import { createRequestHandler } from "../mcp-server/server.mjs";
import { READONLY_TOOLS, resolveProfile } from "../mcp-server/profiles.mjs";

function makeSandbox(profile) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ag-prof-test-"));
  const bridgeDir = path.join(base, "bridge");
  const brainDir = path.join(base, "brain");
  const workspaceRoot = path.join(base, "workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.writeFileSync(path.join(workspaceRoot, "hello.txt"), "hola mundo\n");
  const store = new BridgeStore({
    bridgeDir,
    brainDir,
    workspaceRoot,
    ...(profile !== undefined ? { profile } : {}),
  });
  return { base, bridgeDir, brainDir, workspaceRoot, store };
}

test("PR1. BRIDGE_PROFILE=readonly filtra tools/list a 12 herramientas de lectura y bloquea escritura/ejecucion", async () => {
  const prevProfile = process.env.BRIDGE_PROFILE;
  process.env.BRIDGE_PROFILE = "readonly";
  const { base, workspaceRoot, store } = makeSandbox();
  try {
    const rpc = createRequestHandler(store);

    const listRes = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const names = listRes.result.tools.map((t) => t.name);
    assert.equal(names.length, READONLY_TOOLS.size);
    assert.equal(names.length, 12);
    for (const expected of READONLY_TOOLS) {
      assert.ok(names.includes(expected), `readonly debe anunciar ${expected}`);
    }
    assert.ok(!names.includes("antigravity_write_file"));
    assert.ok(!names.includes("antigravity_run_command"));
    assert.ok(!names.includes("antigravity_rollback"));
    assert.ok(!names.includes("antigravity_dispatch"));

    // antigravity_status muestra profile
    const stRes = await rpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "antigravity_status", arguments: {} },
    });
    assert.equal(stRes.result.isError, false);
    const status = JSON.parse(stRes.result.content[0].text);
    assert.equal(status.profile, "readonly");

    // Lectura permitida: read_file y snapshots list
    const readRes = await rpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "antigravity_read_file", arguments: { path: path.join(workspaceRoot, "hello.txt") } },
    });
    assert.equal(readRes.result.isError, false);

    const snapListRes = await rpc({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "antigravity_snapshots", arguments: { action: "list" } },
    });
    assert.equal(snapListRes.result.isError, false);

    // Mutaciones bloqueadas con error claro
    for (const blocked of [
      { name: "antigravity_write_file", arguments: { path: path.join(workspaceRoot, "x.txt"), content: "x" } },
      { name: "antigravity_edit_file", arguments: { path: path.join(workspaceRoot, "hello.txt"), target_content: "hola", replacement_content: "hi" } },
      { name: "antigravity_run_command", arguments: { command: "echo hi", cwd: workspaceRoot } },
      { name: "antigravity_rollback", arguments: { snap_id: "snap_1" } },
      { name: "antigravity_dispatch", arguments: { title: "t", prompt: "p", cwd: workspaceRoot } },
    ]) {
      const res = await rpc({ jsonrpc: "2.0", id: 10, method: "tools/call", params: blocked });
      assert.equal(res.result.isError, true, `${blocked.name} debe fallar en readonly`);
      assert.match(res.result.content[0].text, /not allowed.*readonly/i);
    }
  } finally {
    if (prevProfile === undefined) delete process.env.BRIDGE_PROFILE;
    else process.env.BRIDGE_PROFILE = prevProfile;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("PR2. BRIDGE_PROFILE=standard bloquea run_command y dispatch accept-edits, pero permite write/edit/plan", async () => {
  const prevProfile = process.env.BRIDGE_PROFILE;
  process.env.BRIDGE_PROFILE = "standard";
  const { base, workspaceRoot, store } = makeSandbox();
  try {
    const rpc = createRequestHandler(store);

    const listRes = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const names = listRes.result.tools.map((t) => t.name);
    assert.equal(names.length, 21);
    assert.ok(!names.includes("antigravity_run_command"));
    assert.ok(names.includes("antigravity_write_file"));
    assert.ok(names.includes("antigravity_dispatch"));
    assert.ok(names.includes("antigravity_rollback"));

    // status muestra profile=standard
    const stRes = await rpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "antigravity_status", arguments: {} },
    });
    assert.equal(JSON.parse(stRes.result.content[0].text).profile, "standard");

    // write_file permitido
    const wrRes = await rpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "antigravity_write_file", arguments: { path: path.join(workspaceRoot, "std.txt"), content: "ok\n" } },
    });
    assert.equal(wrRes.result.isError, false);

    // run_command bloqueado
    const cmdRes = await rpc({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "antigravity_run_command", arguments: { command: "echo no", cwd: workspaceRoot } },
    });
    assert.equal(cmdRes.result.isError, true);
    assert.match(cmdRes.result.content[0].text, /not allowed.*standard/i);

    // dispatch en mode=accept-edits bloqueado
    const dispAccept = await rpc({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "antigravity_dispatch",
        arguments: { title: "edit", prompt: "do", cwd: workspaceRoot, mode: "accept-edits" },
      },
    });
    assert.equal(dispAccept.result.isError, true);
    assert.match(dispAccept.result.content[0].text, /accept-edits.*not allowed.*standard/i);

    // dispatch en mode=plan NO es bloqueado por perfil (falla solo por validacion posterior si cwd invalido)
    const dispPlan = await rpc({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "antigravity_dispatch",
        arguments: { title: "plan", prompt: "do", cwd: path.join(base, "outside"), mode: "plan" },
      },
    });
    assert.equal(dispPlan.result.isError, true);
    assert.match(dispPlan.result.content[0].text, /escapes workspace root/i);
  } finally {
    if (prevProfile === undefined) delete process.env.BRIDGE_PROFILE;
    else process.env.BRIDGE_PROFILE = prevProfile;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("PR3. BRIDGE_PROFILE por defecto es power (22 herramientas) y perfil invalido lanza error", async () => {
  const prevProfile = process.env.BRIDGE_PROFILE;
  delete process.env.BRIDGE_PROFILE;
  const { base, store } = makeSandbox();
  try {
    const rpc = createRequestHandler(store);
    const listRes = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(listRes.result.tools.length, 22);

    const stRes = await rpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "antigravity_status", arguments: {} },
    });
    assert.equal(JSON.parse(stRes.result.content[0].text).profile, "power");

    assert.throws(() => resolveProfile("root"), /Invalid BRIDGE_PROFILE/i);
  } finally {
    if (prevProfile === undefined) delete process.env.BRIDGE_PROFILE;
    else process.env.BRIDGE_PROFILE = prevProfile;
    fs.rmSync(base, { recursive: true, force: true });
  }
});
