import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BridgeStore } from "../mcp-server/bridge-store.mjs";
import { createRequestHandler } from "../mcp-server/server.mjs";

function makeSandbox(extra = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ag-snap-test-"));
  const bridgeDir = path.join(base, "bridge");
  const brainDir = path.join(base, "brain");
  const workspaceRoot = path.join(base, "workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const store = new BridgeStore({
    bridgeDir,
    brainDir,
    workspaceRoot,
    profile: "power",
    ...extra,
  });
  return { base, bridgeDir, brainDir, workspaceRoot, store };
}

test("SN1. edit_file crea instantanea con meta.json + diff + dry_run no cambia nada + rollback reversible", () => {
  const { base, bridgeDir, workspaceRoot, store } = makeSandbox();
  try {
    const file = path.join(workspaceRoot, "app.js");
    fs.writeFileSync(file, "const version = 1;\nconsole.log(version);\n");

    const edited = store.workspace.editFile({
      path: file,
      target_content: "const version = 1;",
      replacement_content: "const version = 2;",
    });
    assert.ok(edited.snapshot_id, "edit_file debe devolver snapshot_id");

    // Verificar meta.json y copia previa en <BRIDGE_DIR>/snapshots/<snap_id>/
    const snapDir = path.join(bridgeDir, "snapshots", edited.snapshot_id);
    const meta = JSON.parse(fs.readFileSync(path.join(snapDir, "meta.json"), "utf8"));
    assert.equal(meta.id, edited.snapshot_id);
    assert.ok(meta.created_at);
    assert.equal(meta.tool, "antigravity_edit_file");
    assert.equal(meta.entries.length, 1);
    assert.equal(meta.entries[0].existed, true);
    assert.ok(meta.entries[0].backup_file);
    assert.match(meta.entries[0].sha256_before, /^[a-f0-9]{64}$/);

    // list compacto
    const listed = store.snapshots.list();
    assert.equal(listed.count, 1);
    assert.equal(listed.snapshots[0].id, edited.snapshot_id);
    assert.equal(listed.snapshots[0].tool, "antigravity_edit_file");
    assert.equal(listed.snapshots[0].paths.length, 1);

    // diff unificado
    const diffRes = store.snapshots.diff({ snap_id: edited.snapshot_id });
    assert.match(diffRes.diff, /-const version = 1;/);
    assert.match(diffRes.diff, /\+const version = 2;/);
    assert.equal(diffRes.truncated, false);

    // dry_run=true por defecto: no modifica archivo ni crea nueva instantanea
    const dry = store.snapshots.rollback({ snap_id: edited.snapshot_id });
    assert.equal(dry.dry_run, true);
    assert.equal(dry.ok, true);
    assert.match(fs.readFileSync(file, "utf8"), /version = 2/);
    assert.equal(store.snapshots.list().total, 1);

    // rollback real (dry_run=false): restaura v1 y crea pre-rollback snapshot reversible
    const rb = store.snapshots.rollback({ snap_id: edited.snapshot_id, dry_run: false });
    assert.equal(rb.ok, true);
    assert.equal(rb.dry_run, false);
    assert.ok(rb.rollback_snapshot_id);
    assert.equal(fs.readFileSync(file, "utf8"), "const version = 1;\nconsole.log(version);\n");

    // Reversibilidad: rollback del rollback vuelve a v2
    const undo = store.snapshots.rollback({ snap_id: rb.rollback_snapshot_id, dry_run: false });
    assert.equal(undo.ok, true);
    assert.equal(fs.readFileSync(file, "utf8"), "const version = 2;\nconsole.log(version);\n");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("SN2. write_file de archivo nuevo: rollback lo borra; mkdir_or_move(move): rollback revierte movimiento", () => {
  const { base, workspaceRoot, store } = makeSandbox();
  try {
    const createdFile = path.join(workspaceRoot, "new-file.txt");
    const written = store.workspace.writeFile({ path: createdFile, content: "hola nuevo\n" });
    assert.ok(written.snapshot_id);
    assert.ok(fs.existsSync(createdFile));

    const rbNew = store.snapshots.rollback({ snap_id: written.snapshot_id, dry_run: false });
    assert.equal(rbNew.ok, true);
    assert.equal(rbNew.deleted.length, 1);
    assert.equal(fs.existsSync(createdFile), false);

    // move: src -> dst y rollback restaura src y borra dst
    const src = path.join(workspaceRoot, "a.txt");
    const dst = path.join(workspaceRoot, "sub", "b.txt");
    fs.writeFileSync(src, "contenido movido\n");
    const moved = store.workspace.mkdirOrMove({ action: "move", path: src, dest_path: dst });
    assert.ok(moved.snapshot_id);
    assert.equal(fs.existsSync(src), false);
    assert.equal(fs.existsSync(dst), true);

    const rbMove = store.snapshots.rollback({ snap_id: moved.snapshot_id, dry_run: false });
    assert.equal(rbMove.ok, true);
    assert.equal(fs.existsSync(src), true);
    assert.equal(fs.readFileSync(src, "utf8"), "contenido movido\n");
    assert.equal(fs.existsSync(dst), false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("SN3. rollback rehusa si el archivo cambio despues salvo force:true", () => {
  const { base, workspaceRoot, store } = makeSandbox();
  try {
    const file = path.join(workspaceRoot, "conflict.txt");
    fs.writeFileSync(file, "v1\n");

    const s1 = store.workspace.editFile({ path: file, target_content: "v1", replacement_content: "v2" });
    // Segundo cambio posterior
    store.workspace.editFile({ path: file, target_content: "v2", replacement_content: "v3" });

    // dry_run reporta conflicto sin tocar nada
    const dry = store.snapshots.rollback({ snap_id: s1.snapshot_id, dry_run: true });
    assert.equal(dry.ok, false);
    assert.equal(dry.conflicts.length, 1);
    assert.equal(fs.readFileSync(file, "utf8"), "v3\n");

    // dry_run:false rehusa sin force
    assert.throws(
      () => store.snapshots.rollback({ snap_id: s1.snapshot_id, dry_run: false }),
      /Rollback refused.*changed since snapshot/i
    );
    assert.equal(fs.readFileSync(file, "utf8"), "v3\n");

    // con force:true restaura v1
    const forced = store.snapshots.rollback({ snap_id: s1.snapshot_id, dry_run: false, force: true });
    assert.equal(forced.ok, true);
    assert.equal(forced.forced, true);
    assert.equal(fs.readFileSync(file, "utf8"), "v1\n");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("SN4. retencion por cantidad y por bytes elimina las mas viejas; archivos > 5 MB se marcan skipped", () => {
  const { base, bridgeDir, workspaceRoot, store } = makeSandbox({
    snapshotOptions: { maxCount: 3, maxBytes: 10_000_000 },
  });
  try {
    const file = path.join(workspaceRoot, "counter.txt");
    const ids = [];
    for (let i = 0; i < 5; i++) {
      const res = store.workspace.writeFile({ path: file, content: `iter-${i}\n` });
      ids.push(res.snapshot_id);
    }

    const listed = store.snapshots.list({ limit: 20 });
    assert.equal(listed.total, 3);
    const remainingIds = listed.snapshots.map((s) => s.id);
    assert.ok(!remainingIds.includes(ids[0]), "la instantanea mas vieja debe haberse borrado");
    assert.ok(!remainingIds.includes(ids[1]), "la segunda mas vieja debe haberse borrado");
    assert.ok(remainingIds.includes(ids[4]), "la mas reciente debe conservarse");

    // Retencion por bytes
    const byteStore = new BridgeStore({
      bridgeDir: path.join(base, "bridge-bytes"),
      brainDir: path.join(base, "brain"),
      workspaceRoot,
      profile: "power",
      snapshotOptions: { maxCount: 200, maxBytes: 2500 },
    });
    const bigText = path.join(workspaceRoot, "chunk.txt");
    const b1 = byteStore.workspace.writeFile({ path: bigText, content: "A".repeat(1200) });
    const b2 = byteStore.workspace.writeFile({ path: bigText, content: "B".repeat(1200) });
    const b3 = byteStore.workspace.writeFile({ path: bigText, content: "C".repeat(1200) });
    const bList = byteStore.snapshots.list().snapshots.map((s) => s.id);
    assert.ok(!bList.includes(b1.snapshot_id), "retencion por bytes debe purgar las mas viejas");
    assert.ok(bList.includes(b3.snapshot_id));
    assert.ok(b2.snapshot_id);

    // Archivo > 5 MB marcado skipped (no copiado)
    const hugeFile = path.join(workspaceRoot, "huge.txt");
    fs.writeFileSync(hugeFile, Buffer.alloc(5 * 1024 * 1024 + 128, 0x61));
    const overRes = store.workspace.writeFile({ path: hugeFile, content: "small now\n" });
    const meta = JSON.parse(
      fs.readFileSync(path.join(bridgeDir, "snapshots", overRes.snapshot_id, "meta.json"), "utf8")
    );
    assert.equal(meta.entries[0].skipped, true);
    assert.equal(meta.entries[0].backup_file, null);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("SN5. firewall bloquea rutas fuera del workspace o sensibles en rollback y diff; diff recorta a 8 KB", async () => {
  const { base, bridgeDir, workspaceRoot, store } = makeSandbox();
  try {
    // 1) Meta manipulada apuntando fuera del workspace
    const outsidePath = path.join(base, "outside-secret.txt");
    fs.writeFileSync(outsidePath, "NO TOCAR");
    const fakeSnapId = "snap_tampered_outside";
    const fakeDir = path.join(bridgeDir, "snapshots", fakeSnapId);
    fs.mkdirSync(fakeDir, { recursive: true });
    fs.writeFileSync(path.join(fakeDir, "0.bak"), "pwned");
    fs.writeFileSync(
      path.join(fakeDir, "meta.json"),
      JSON.stringify({
        id: fakeSnapId,
        created_at: new Date().toISOString(),
        tool: "antigravity_write_file",
        entries: [{ path: outsidePath, existed: true, backup_file: "0.bak", sha256_before: "0".repeat(64) }],
      })
    );

    assert.throws(() => store.snapshots.rollback({ snap_id: fakeSnapId, dry_run: false }), /escapes workspace root/i);
    assert.throws(() => store.snapshots.diff({ snap_id: fakeSnapId }), /escapes workspace root/i);
    assert.equal(fs.readFileSync(outsidePath, "utf8"), "NO TOCAR");

    // 2) Meta manipulada apuntando a .env dentro del workspace
    const envSnapId = "snap_tampered_env";
    const envDir = path.join(bridgeDir, "snapshots", envSnapId);
    fs.mkdirSync(envDir, { recursive: true });
    fs.writeFileSync(
      path.join(envDir, "meta.json"),
      JSON.stringify({
        id: envSnapId,
        created_at: new Date().toISOString(),
        tool: "antigravity_write_file",
        entries: [{ path: path.join(workspaceRoot, ".env"), existed: false, backup_file: null, sha256_before: null }],
      })
    );
    assert.throws(() => store.snapshots.rollback({ snap_id: envSnapId, dry_run: false }), /protected/i);

    // 3) Diff grande recortado a 8 KB via MCP handler
    const bigFile = path.join(workspaceRoot, "large.txt");
    const linesA = Array.from({ length: 300 }, (_, i) => `linea_original_${i}_` + "x".repeat(40)).join("\n");
    const linesB = Array.from({ length: 300 }, (_, i) => `linea_cambiada_${i}_` + "y".repeat(40)).join("\n");
    fs.writeFileSync(bigFile, linesA);
    const wr = store.workspace.writeFile({ path: bigFile, content: linesB });

    const rpc = createRequestHandler(store);
    const diffMsg = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "antigravity_snapshots", arguments: { action: "diff", snap_id: wr.snapshot_id } },
    });
    const diffPayload = JSON.parse(diffMsg.result.content[0].text);
    assert.equal(diffPayload.truncated, true);
    assert.ok(Buffer.byteLength(diffPayload.diff, "utf8") <= 8192 + 64);

    // 4) MCP antigravity_rollback default dry_run=true
    const rbDryMsg = await rpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "antigravity_rollback", arguments: { snap_id: wr.snapshot_id } },
    });
    const rbDryPayload = JSON.parse(rbDryMsg.result.content[0].text);
    assert.equal(rbDryPayload.dry_run, true);
    assert.equal(fs.readFileSync(bigFile, "utf8"), linesB);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
