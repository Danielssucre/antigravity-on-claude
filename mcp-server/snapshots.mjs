// Instantaneas previas a mutaciones + diff + rollback reversible (0 dependencias externas).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const DEFAULT_MAX_SNAPSHOTS = 200;
export const DEFAULT_MAX_BYTES = 200 * 1024 * 1024; // 200 MB
export const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB
export const MAX_DIFF_BYTES = 8 * 1024; // 8 KB

const SAFE_SNAP_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function isLikelyBinary(buf) {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function atomicWriteBuffer(filePath, buf, mode = 0o644) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  fs.writeFileSync(tmp, buf, { mode });
  fs.renameSync(tmp, filePath);
}

function dirSizeBytes(dirPath) {
  let total = 0;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const ent of entries) {
    const full = path.join(dirPath, ent.name);
    try {
      const st = fs.lstatSync(full);
      if (st.isFile()) total += st.size;
      else if (st.isDirectory()) total += dirSizeBytes(full);
    } catch {
      // ignore vanished files
    }
  }
  return total;
}

/**
 * Diff unificado simple linea a linea (LCS para archivos normales, fallback rapido para archivos grandes).
 */
export function unifiedDiff(oldText, newText, labelA, labelB, contextLines = 3) {
  const a = oldText === "" ? [] : oldText.split(/\r?\n/);
  const b = newText === "" ? [] : newText.split(/\r?\n/);

  let ops;
  if (a.length * b.length <= 2_000_000) {
    const n = a.length;
    const m = b.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (a[i] === b[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
        else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
    ops = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        ops.push({ type: " ", line: a[i], oldLine: i + 1, newLine: j + 1 });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: "-", line: a[i], oldLine: i + 1, newLine: j + 1 });
        i++;
      } else {
        ops.push({ type: "+", line: b[j], oldLine: i + 1, newLine: j + 1 });
        j++;
      }
    }
    while (i < n) {
      ops.push({ type: "-", line: a[i], oldLine: i + 1, newLine: j + 1 });
      i++;
    }
    while (j < m) {
      ops.push({ type: "+", line: b[j], oldLine: i + 1, newLine: j + 1 });
      j++;
    }
  } else {
    // Fallback O(n+m): recorta prefijo y sufijo comun
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    let endA = a.length - 1;
    let endB = b.length - 1;
    while (endA >= start && endB >= start && a[endA] === b[endB]) {
      endA--;
      endB--;
    }
    ops = [];
    for (let k = 0; k < start; k++) ops.push({ type: " ", line: a[k], oldLine: k + 1, newLine: k + 1 });
    for (let k = start; k <= endA; k++) ops.push({ type: "-", line: a[k], oldLine: k + 1, newLine: start + 1 });
    for (let k = start; k <= endB; k++) ops.push({ type: "+", line: b[k], oldLine: endA + 2, newLine: k + 1 });
    for (let k = 1; endA + k < a.length; k++) {
      ops.push({ type: " ", line: a[endA + k], oldLine: endA + k + 1, newLine: endB + k + 1 });
    }
  }

  const changedIndices = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].type !== " ") changedIndices.push(idx);
  }
  if (changedIndices.length === 0) return "";

  const hunks = [];
  let hunkStart = Math.max(0, changedIndices[0] - contextLines);
  let hunkEnd = Math.min(ops.length - 1, changedIndices[0] + contextLines);
  for (let c = 1; c < changedIndices.length; c++) {
    const nextStart = Math.max(0, changedIndices[c] - contextLines);
    const nextEnd = Math.min(ops.length - 1, changedIndices[c] + contextLines);
    if (nextStart <= hunkEnd + 1) {
      hunkEnd = Math.max(hunkEnd, nextEnd);
    } else {
      hunks.push([hunkStart, hunkEnd]);
      hunkStart = nextStart;
      hunkEnd = nextEnd;
    }
  }
  hunks.push([hunkStart, hunkEnd]);

  const out = [`--- ${labelA}`, `+++ ${labelB}`];
  for (const [s, e] of hunks) {
    const slice = ops.slice(s, e + 1);
    const oldCount = slice.filter((o) => o.type !== "+").length;
    const newCount = slice.filter((o) => o.type !== "-").length;
    const oldStart = oldCount === 0 ? Math.max(0, slice[0].oldLine - 1) : slice[0].oldLine;
    const newStart = newCount === 0 ? Math.max(0, slice[0].newLine - 1) : slice[0].newLine;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      out.push(`${op.type}${op.line}`);
    }
  }
  return out.join("\n");
}

function truncateUtf8(str, maxBytes) {
  const totalBytes = Buffer.byteLength(str, "utf8");
  if (totalBytes <= maxBytes) {
    return { text: str, truncated: false, bytes: totalBytes };
  }
  const suffix = `\n... [diff truncated to ${maxBytes} bytes; total ${totalBytes} bytes]`;
  const budget = Math.max(64, maxBytes - Buffer.byteLength(suffix, "utf8"));
  const buf = Buffer.from(str, "utf8").subarray(0, budget);
  return {
    text: buf.toString("utf8") + suffix,
    truncated: true,
    bytes: totalBytes,
  };
}

export class SnapshotStore {
  constructor({
    snapshotsDir,
    workspace,
    onAudit = () => {},
    maxCount = DEFAULT_MAX_SNAPSHOTS,
    maxBytes = DEFAULT_MAX_BYTES,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  }) {
    if (!snapshotsDir) throw new Error("snapshotsDir is required");
    if (!workspace) throw new Error("workspace is required");
    this.snapshotsDir = path.resolve(snapshotsDir);
    this.workspace = workspace;
    this.onAudit = onAudit;
    this.maxCount = maxCount;
    this.maxBytes = maxBytes;
    this.maxFileBytes = maxFileBytes;
    this._seq = 0;
    fs.mkdirSync(this.snapshotsDir, { recursive: true, mode: 0o700 });
  }

  _nextId() {
    this._seq += 1;
    const seqStr = String(this._seq).padStart(4, "0");
    return `snap_${Date.now()}_${seqStr}_${crypto.randomBytes(3).toString("hex")}`;
  }

  _snapDir(snapId) {
    if (!snapId || typeof snapId !== "string" || !SAFE_SNAP_ID_RE.test(snapId) || snapId.includes("..")) {
      throw new Error("Invalid snap_id format");
    }
    const dir = path.resolve(this.snapshotsDir, snapId);
    if (!dir.startsWith(this.snapshotsDir + path.sep)) {
      throw new Error("Invalid snap_id path");
    }
    return dir;
  }

  _readMeta(snapId) {
    const dir = this._snapDir(snapId);
    const metaPath = path.join(dir, "meta.json");
    if (!fs.existsSync(metaPath)) {
      throw new Error(`Snapshot not found: ${snapId}`);
    }
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    return { dir, metaPath, meta };
  }

  _validateTargetPath(filePath) {
    const safe = this.workspace.resolveSafePath(filePath, { mustExist: false });
    if (fs.existsSync(safe)) {
      return this.workspace.resolveSafePath(filePath, { mustExist: true });
    }
    return safe;
  }

  _loadAllMetas() {
    if (!fs.existsSync(this.snapshotsDir)) return [];
    const dirs = fs.readdirSync(this.snapshotsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    const items = [];
    for (const d of dirs) {
      const fullDir = path.join(this.snapshotsDir, d.name);
      const metaPath = path.join(fullDir, "meta.json");
      let meta = null;
      try {
        if (fs.existsSync(metaPath)) {
          meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        }
      } catch {
        meta = null;
      }
      if (!meta || !meta.id) continue;
      items.push({
        id: meta.id,
        dir: fullDir,
        meta,
        bytes: dirSizeBytes(fullDir),
      });
    }
    items.sort((a, b) => {
      const cmp = String(a.meta.created_at || "").localeCompare(String(b.meta.created_at || ""));
      return cmp !== 0 ? cmp : String(a.id).localeCompare(String(b.id));
    });
    return items;
  }

  capture({ tool, paths }) {
    if (!tool || typeof tool !== "string") throw new Error("tool is required");
    if (!Array.isArray(paths) || paths.length === 0) throw new Error("paths must be a non-empty array");

    const uniquePaths = [];
    for (const p of paths) {
      const safe = this._validateTargetPath(p);
      if (!uniquePaths.includes(safe)) uniquePaths.push(safe);
    }

    const id = this._nextId();
    const dir = this._snapDir(id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    const entries = [];
    for (let i = 0; i < uniquePaths.length; i++) {
      const targetPath = uniquePaths[i];
      if (!fs.existsSync(targetPath)) {
        entries.push({
          path: targetPath,
          existed: false,
          backup_file: null,
          sha256_before: null,
          skipped: false,
        });
        continue;
      }

      const st = fs.lstatSync(targetPath);
      if (!st.isFile()) {
        entries.push({
          path: targetPath,
          existed: true,
          backup_file: null,
          sha256_before: null,
          skipped: true,
          skip_reason: "not a regular file",
        });
        continue;
      }

      if (st.size > this.maxFileBytes) {
        entries.push({
          path: targetPath,
          existed: true,
          backup_file: null,
          sha256_before: null,
          skipped: true,
          skip_reason: `file exceeds ${this.maxFileBytes} bytes (${st.size} bytes)`,
        });
        continue;
      }

      const buf = fs.readFileSync(targetPath);
      const backupFile = `${i}.bak`;
      fs.writeFileSync(path.join(dir, backupFile), buf, { mode: 0o600 });
      entries.push({
        path: targetPath,
        existed: true,
        backup_file: backupFile,
        sha256_before: sha256Buffer(buf),
        skipped: false,
      });
    }

    const meta = {
      id,
      created_at: new Date().toISOString(),
      tool,
      entries,
    };
    atomicWriteJson(path.join(dir, "meta.json"), meta);
    this.enforceRetention(id);
    return meta;
  }

  finalize(snapId) {
    const { metaPath, meta } = this._readMeta(snapId);
    for (const entry of meta.entries) {
      if (!fs.existsSync(entry.path)) {
        entry.existed_after = false;
        entry.sha256_after = null;
        continue;
      }
      try {
        const st = fs.lstatSync(entry.path);
        if (st.isFile() && st.size <= this.maxFileBytes) {
          entry.existed_after = true;
          entry.sha256_after = sha256Buffer(fs.readFileSync(entry.path));
        } else {
          entry.existed_after = true;
          entry.sha256_after = null;
        }
      } catch {
        entry.existed_after = false;
        entry.sha256_after = null;
      }
    }
    atomicWriteJson(metaPath, meta);
    this.enforceRetention(snapId);
    return meta;
  }

  enforceRetention(keepId = null) {
    const items = this._loadAllMetas();
    let totalBytes = items.reduce((sum, it) => sum + it.bytes, 0);
    const removed = [];

    while ((items.length > this.maxCount || totalBytes > this.maxBytes) && items.length > 1) {
      const idx = items.findIndex((it) => it.id !== keepId);
      if (idx === -1) break;
      const [victim] = items.splice(idx, 1);
      const resolvedVictim = path.resolve(victim.dir);
      if (resolvedVictim.startsWith(this.snapshotsDir + path.sep)) {
        fs.rmSync(resolvedVictim, { recursive: true, force: true });
        totalBytes -= victim.bytes;
        removed.push(victim.id);
      }
    }
    return removed;
  }

  list({ limit = 20 } = {}) {
    const maxItems = Math.max(1, Math.min(Number(limit) || 20, 200));
    const all = this._loadAllMetas().reverse(); // mas recientes primero
    const sliced = all.slice(0, maxItems).map(({ meta }) => ({
      id: meta.id,
      created_at: meta.created_at,
      tool: meta.tool,
      paths: Array.isArray(meta.entries) ? meta.entries.map((e) => e.path) : [],
    }));
    return {
      count: sliced.length,
      total: all.length,
      snapshots: sliced,
    };
  }

  diff({ snap_id } = {}) {
    const { dir, meta } = this._readMeta(snap_id);
    const chunks = [];

    for (const entry of meta.entries || []) {
      // Todas las rutas pasan por el firewall existente
      const safePath = this._validateTargetPath(entry.path);
      if (entry.skipped) {
        chunks.push(
          `--- a/${safePath} (snapshot ${meta.id})\n+++ b/${safePath} (current)\n@@ skipped: ${entry.skip_reason || "file > 5 MB"} @@`
        );
        continue;
      }

      const beforeBuf =
        entry.existed && entry.backup_file && fs.existsSync(path.join(dir, entry.backup_file))
          ? fs.readFileSync(path.join(dir, entry.backup_file))
          : null;
      const currExists = fs.existsSync(safePath) && fs.lstatSync(safePath).isFile();
      const currBuf = currExists ? fs.readFileSync(safePath) : null;

      if ((beforeBuf && isLikelyBinary(beforeBuf)) || (currBuf && isLikelyBinary(currBuf))) {
        const same = beforeBuf && currBuf && Buffer.compare(beforeBuf, currBuf) === 0;
        chunks.push(
          `--- a/${safePath} (snapshot ${meta.id})\n+++ b/${safePath} (current)\n${same ? "Binary files identical" : "Binary files differ"}`
        );
        continue;
      }

      const beforeText = beforeBuf ? beforeBuf.toString("utf8") : "";
      const currText = currBuf ? currBuf.toString("utf8") : "";
      const d = unifiedDiff(
        beforeText,
        currText,
        `a/${safePath} (snapshot ${meta.id}${entry.existed ? "" : ", absent"})`,
        `b/${safePath} (current${currExists ? "" : ", absent"})`
      );
      chunks.push(d || `--- a/${safePath}\n+++ b/${safePath}\n(no changes)`);
    }

    const joined = chunks.join("\n\n");
    const clipped = truncateUtf8(joined, MAX_DIFF_BYTES);
    return {
      snap_id: meta.id,
      created_at: meta.created_at,
      tool: meta.tool,
      truncated: clipped.truncated,
      bytes: clipped.bytes,
      diff: clipped.text,
    };
  }

  rollback({ snap_id, dry_run = true, force = false } = {}) {
    const { dir, meta } = this._readMeta(snap_id);
    const entries = Array.isArray(meta.entries) ? meta.entries : [];

    // 1) Firewall obligatorio para todas las rutas
    const safeEntries = entries.map((entry) => ({
      entry,
      safePath: this._validateTargetPath(entry.path),
    }));

    // 2) Buscar instantaneas posteriores por si meta no tiene sha256_after
    const allMetas = this._loadAllMetas();
    const myIdx = allMetas.findIndex((m) => m.id === meta.id);
    const newerMetas = myIdx >= 0 ? allMetas.slice(myIdx + 1) : [];

    const conflicts = [];
    const unrestorable = [];
    const actions = [];

    for (const { entry, safePath } of safeEntries) {
      const currExists = fs.existsSync(safePath);
      let currSha = null;
      if (currExists) {
        const st = fs.lstatSync(safePath);
        if (st.isFile() && st.size <= this.maxFileBytes) {
          currSha = sha256Buffer(fs.readFileSync(safePath));
        }
      }

      // Determinar estado esperado tras snap_id
      let expectedExisted;
      let expectedSha;
      if (entry.existed_after !== undefined) {
        expectedExisted = entry.existed_after;
        expectedSha = entry.sha256_after ?? null;
      } else {
        for (const newer of newerMetas) {
          const match = (newer.meta.entries || []).find((ne) => ne.path === entry.path);
          if (match) {
            expectedExisted = match.existed;
            expectedSha = match.sha256_before ?? null;
            break;
          }
        }
      }

      if (expectedExisted !== undefined) {
        const stateMismatch =
          currExists !== expectedExisted || (expectedExisted && expectedSha !== null && currSha !== expectedSha);
        if (stateMismatch) {
          conflicts.push({
            path: safePath,
            reason: "file changed since snapshot",
            expected_existed: expectedExisted,
            current_existed: currExists,
            expected_sha256: expectedSha,
            current_sha256: currSha,
          });
        }
      }

      if (entry.existed && entry.skipped) {
        unrestorable.push({
          path: safePath,
          reason: entry.skip_reason || "backup skipped (>5 MB)",
        });
        actions.push({ path: safePath, action: "skip", reason: entry.skip_reason || "backup skipped" });
      } else if (entry.existed) {
        actions.push({ path: safePath, action: "restore", sha256_target: entry.sha256_before });
      } else {
        actions.push({ path: safePath, action: currExists ? "delete" : "noop_already_absent" });
      }
    }

    if (dry_run) {
      return {
        ok: conflicts.length === 0 && unrestorable.length === 0,
        dry_run: true,
        snap_id: meta.id,
        force: Boolean(force),
        would_apply: Boolean(force) || (conflicts.length === 0 && unrestorable.length === 0),
        actions,
        conflicts,
        unrestorable,
      };
    }

    if (conflicts.length > 0 && !force) {
      throw new Error(
        `Rollback refused: ${conflicts.length} file(s) changed since snapshot '${meta.id}' (${conflicts.map((c) => c.path).join(", ")}). Pass force=true to override.`
      );
    }
    if (unrestorable.length > 0 && !force) {
      throw new Error(
        `Rollback refused: ${unrestorable.length} file(s) were skipped during snapshot '${meta.id}' (no backup copy): ${unrestorable.map((u) => u.path).join(", ")}.`
      );
    }

    // 3) Crear instantanea previa al rollback (rollback reversible)
    const preSnap = this.capture({
      tool: "antigravity_rollback",
      paths: safeEntries.map((x) => x.safePath),
    });

    const restored = [];
    const deleted = [];
    const skipped = [];

    for (const { entry, safePath } of safeEntries) {
      if (entry.existed && entry.skipped) {
        skipped.push(safePath);
        continue;
      }

      if (entry.existed) {
        const backupPath = entry.backup_file ? path.join(dir, entry.backup_file) : null;
        if (!backupPath || !fs.existsSync(backupPath)) {
          throw new Error(`Backup file missing for ${safePath} in snapshot ${meta.id}`);
        }
        const buf = fs.readFileSync(backupPath);
        atomicWriteBuffer(safePath, buf, 0o644);
        restored.push(safePath);
      } else {
        if (fs.existsSync(safePath)) {
          const st = fs.lstatSync(safePath);
          if (st.isDirectory()) {
            skipped.push(safePath);
          } else {
            fs.unlinkSync(safePath);
            deleted.push(safePath);
          }
        }
      }
    }

    this.finalize(preSnap.id);
    this.onAudit("snapshot_rolled_back", {
      snap_id: meta.id,
      rollback_snapshot_id: preSnap.id,
      restored,
      deleted,
      skipped,
      forced: Boolean(force),
    });

    return {
      ok: true,
      dry_run: false,
      snap_id: meta.id,
      rollback_snapshot_id: preSnap.id,
      forced: Boolean(force),
      restored,
      deleted,
      skipped,
    };
  }
}
