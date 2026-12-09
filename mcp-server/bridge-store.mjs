import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { WorkspaceOps } from "./workspace-ops.mjs";
import { SnapshotStore } from "./snapshots.mjs";
import { redactSecrets } from "./redact.mjs";
import { resolveProfile } from "./profiles.mjs";

const SAFE_KEY_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const ALLOWED_ROLES = new Set(["claude", "antigravity"]);
const ALLOWED_STATUSES = new Set(["pending", "in_progress", "completed", "failed"]);
const ALLOWED_PRIORITIES = new Set(["low", "normal", "high", "urgent"]);
const ALLOWED_ARTIFACT_EXTS = new Set([".md", ".txt", ".json", ".yaml", ".yml"]);
const BLOCKED_FILENAME_RE = /(^\.env|secret|token|credential|auth\.json|id_rsa|\.pem$|\.key$)/i;

const DEFAULT_MAX_READ_BYTES = 32 * 1024;
const HARD_MAX_READ_BYTES = 128 * 1024;
const MAX_PAYLOAD_CHARS = 200_000;

function resolveHome(p) {
  if (!p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  const serialized = JSON.stringify(data, null, 2) + "\n";
  fs.writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

function safeReadJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export class BridgeStore {
  constructor(options = {}) {
    const bridgeEnv =
      options.bridgeDir ||
      process.env.ANTIGRAVITY_BRIDGE_DIR ||
      process.env.BRIDGE_DIR ||
      path.join(os.homedir(), ".antigravity-claude-bridge");
    const brainEnv =
      options.brainDir || process.env.ANTIGRAVITY_BRAIN_DIR || path.join(os.homedir(), ".gemini", "antigravity", "brain");

    this._explicitProfile = options.profile !== undefined ? resolveProfile(options.profile) : null;
    this.bridgeDir = path.resolve(resolveHome(bridgeEnv));
    this.brainDir = path.resolve(resolveHome(brainEnv));
    this.tasksDir = path.join(this.bridgeDir, "tasks");
    this.contextDir = path.join(this.bridgeDir, "context");
    this.snapshotsDir = path.join(this.bridgeDir, "snapshots");
    this.eventsFile = path.join(this.bridgeDir, "events.jsonl");

    this.ensureInitialized();

    this.workspace = new WorkspaceOps({
      workspaceRoot: options.workspaceRoot,
      onAudit: (type, details) => this.appendEvent(type, details),
    });

    this.snapshots = new SnapshotStore({
      snapshotsDir: this.snapshotsDir,
      workspace: this.workspace,
      onAudit: (type, details) => this.appendEvent(type, details),
      ...(options.snapshotOptions || {}),
    });
    this.workspace.snapshots = this.snapshots;
  }

  get profile() {
    return this._explicitProfile ?? resolveProfile(process.env.BRIDGE_PROFILE);
  }

  ensureInitialized() {
    fs.mkdirSync(this.tasksDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.contextDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.snapshotsDir, { recursive: true, mode: 0o700 });
  }

  appendEvent(type, details = {}) {
    const entry = {
      ts: new Date().toISOString(),
      type,
      ...details,
    };
    fs.appendFileSync(this.eventsFile, JSON.stringify(entry) + "\n", { encoding: "utf8", mode: 0o600 });
  }

  getStatus() {
    const tasks = this.listTasks({});
    const counts = { pending: 0, in_progress: 0, completed: 0, failed: 0 };
    for (const t of tasks) {
      if (counts[t.status] !== undefined) counts[t.status] += 1;
    }

    const contexts = this.listContextKeys();
    const brainExists = fs.existsSync(this.brainDir);
    const recentArtifacts = brainExists ? this.listArtifacts({ limit: 5 }) : [];

    return {
      ok: true,
      version: "2.0.0",
      profile: this.profile,
      system: {
        platform: process.platform,
        arch: process.arch,
        hostname: os.hostname(),
      },
      workspace_root: this.workspace.workspaceRoot,
      bridge_dir: this.bridgeDir,
      antigravity_brain_dir: this.brainDir,
      antigravity_brain_detected: brainExists,
      capabilities: [
        "list_projects",
        "list_dir",
        "find_files",
        "grep_search",
        "read_file",
        "write_file",
        "edit_file",
        "mkdir_or_move",
        "run_command",
        "artifacts_read_write",
        "task_bus",
        "shared_context",
        "snapshots",
        "rollback",
      ],
      tasks_summary: {
        total: tasks.length,
        ...counts,
      },
      shared_context_keys: contexts.length,
      recent_artifacts_count: recentArtifacts.length,
      timestamp: new Date().toISOString(),
    };
  }

  sendTask({
    title,
    prompt,
    sender = "claude",
    recipient = "antigravity",
    priority = "normal",
    workspace = "",
    files = [],
    metadata = {},
  }) {
    if (!title || typeof title !== "string" || title.trim().length === 0) {
      throw new Error("title is required and must be a non-empty string");
    }
    if (!prompt || typeof prompt !== "string" || prompt.trim().length === 0) {
      throw new Error("prompt is required and must be a non-empty string");
    }
    if (prompt.length > MAX_PAYLOAD_CHARS) {
      throw new Error(`prompt exceeds max length of ${MAX_PAYLOAD_CHARS} characters`);
    }
    if (!ALLOWED_ROLES.has(sender)) {
      throw new Error(`sender must be one of: ${[...ALLOWED_ROLES].join(", ")}`);
    }
    if (!ALLOWED_ROLES.has(recipient)) {
      throw new Error(`recipient must be one of: ${[...ALLOWED_ROLES].join(", ")}`);
    }
    if (!ALLOWED_PRIORITIES.has(priority)) {
      throw new Error(`priority must be one of: ${[...ALLOWED_PRIORITIES].join(", ")}`);
    }

    const id = `task_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    const now = new Date().toISOString();
    const task = {
      id,
      title: title.trim().slice(0, 200),
      prompt: prompt.trim(),
      sender,
      recipient,
      priority,
      status: "pending",
      workspace: typeof workspace === "string" ? workspace.trim() : "",
      files: Array.isArray(files) ? files.filter((f) => typeof f === "string").slice(0, 50) : [],
      metadata: metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {},
      created_at: now,
      updated_at: now,
      result: null,
    };

    const filePath = path.join(this.tasksDir, `${id}.json`);
    atomicWriteJson(filePath, task);
    this.appendEvent("task_created", { id, sender, recipient, priority, title: task.title });
    return task;
  }

  getTask(taskId) {
    if (!taskId || !SAFE_KEY_RE.test(taskId)) {
      throw new Error("Invalid task_id format");
    }
    const filePath = path.join(this.tasksDir, `${taskId}.json`);
    const task = safeReadJson(filePath, null);
    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }
    return task;
  }

  listTasks({ status, recipient, sender, limit = 50 } = {}) {
    if (status && !ALLOWED_STATUSES.has(status)) {
      throw new Error(`Invalid status filter: ${status}`);
    }
    if (recipient && !ALLOWED_ROLES.has(recipient)) {
      throw new Error(`Invalid recipient filter: ${recipient}`);
    }
    if (sender && !ALLOWED_ROLES.has(sender)) {
      throw new Error(`Invalid sender filter: ${sender}`);
    }

    const maxItems = Math.max(1, Math.min(Number(limit) || 50, 200));
    const entries = fs.readdirSync(this.tasksDir).filter((f) => f.endsWith(".json"));
    const tasks = [];

    for (const filename of entries) {
      const task = safeReadJson(path.join(this.tasksDir, filename), null);
      if (!task) continue;
      if (status && task.status !== status) continue;
      if (recipient && task.recipient !== recipient) continue;
      if (sender && task.sender !== sender) continue;
      tasks.push(task);
    }

    tasks.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
    return tasks.slice(0, maxItems);
  }

  completeTask({
    task_id,
    status = "completed",
    summary,
    modified_files = [],
    verification = "",
    completed_by = "antigravity",
  }) {
    if (!task_id || !SAFE_KEY_RE.test(task_id)) {
      throw new Error("Invalid task_id format");
    }
    if (status !== "completed" && status !== "failed" && status !== "in_progress") {
      throw new Error("status must be 'in_progress', 'completed', or 'failed'");
    }
    if (!ALLOWED_ROLES.has(completed_by)) {
      throw new Error(`completed_by must be one of: ${[...ALLOWED_ROLES].join(", ")}`);
    }

    const task = this.getTask(task_id);
    task.status = status;
    task.updated_at = new Date().toISOString();
    task.result = {
      summary: typeof summary === "string" ? summary.slice(0, MAX_PAYLOAD_CHARS) : "",
      modified_files: Array.isArray(modified_files) ? modified_files.filter((f) => typeof f === "string").slice(0, 100) : [],
      verification: typeof verification === "string" ? verification.slice(0, 20_000) : "",
      completed_by,
      completed_at: task.updated_at,
    };

    const filePath = path.join(this.tasksDir, `${task_id}.json`);
    atomicWriteJson(filePath, task);
    this.appendEvent("task_updated", { id: task_id, status, completed_by });
    return task;
  }

  shareContext({ key, content, author = "claude", tags = [] }) {
    if (!key || !SAFE_KEY_RE.test(key)) {
      throw new Error("key must match ^[a-zA-Z0-9._-]{1,128}$");
    }
    if (typeof content !== "string" || content.length === 0) {
      throw new Error("content must be a non-empty string");
    }
    if (content.length > MAX_PAYLOAD_CHARS) {
      throw new Error(`content exceeds max length of ${MAX_PAYLOAD_CHARS} characters`);
    }
    if (!ALLOWED_ROLES.has(author)) {
      throw new Error(`author must be one of: ${[...ALLOWED_ROLES].join(", ")}`);
    }

    const now = new Date().toISOString();
    const record = {
      key,
      author,
      tags: Array.isArray(tags) ? tags.filter((t) => typeof t === "string").slice(0, 20) : [],
      updated_at: now,
      bytes: Buffer.byteLength(content, "utf8"),
      content,
    };

    const filePath = path.join(this.contextDir, `${key}.json`);
    atomicWriteJson(filePath, record);
    this.appendEvent("context_shared", { key, author, bytes: record.bytes });
    return {
      key: record.key,
      author: record.author,
      tags: record.tags,
      updated_at: record.updated_at,
      bytes: record.bytes,
    };
  }

  listContextKeys() {
    const entries = fs.readdirSync(this.contextDir).filter((f) => f.endsWith(".json"));
    const items = [];
    for (const filename of entries) {
      const rec = safeReadJson(path.join(this.contextDir, filename), null);
      if (!rec) continue;
      items.push({
        key: rec.key,
        author: rec.author,
        tags: rec.tags || [],
        updated_at: rec.updated_at,
        bytes: rec.bytes || 0,
      });
    }
    items.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
    return items;
  }

  readContext(key) {
    if (!key) {
      return { keys: this.listContextKeys() };
    }
    if (!SAFE_KEY_RE.test(key)) {
      throw new Error("Invalid key format");
    }
    const filePath = path.join(this.contextDir, `${key}.json`);
    const rec = safeReadJson(filePath, null);
    if (!rec) {
      throw new Error(`Context key not found: ${key}`);
    }
    return rec;
  }

  listArtifacts({ conversation_id, limit = 25 } = {}) {
    if (!fs.existsSync(this.brainDir)) {
      return [];
    }

    const maxItems = Math.max(1, Math.min(Number(limit) || 25, 100));
    const rootReal = fs.realpathSync(this.brainDir);
    const results = [];

    let convDirs = [];
    if (conversation_id) {
      if (!SAFE_KEY_RE.test(conversation_id)) {
        throw new Error("Invalid conversation_id format");
      }
      const target = path.join(rootReal, conversation_id);
      if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
        convDirs = [conversation_id];
      }
    } else {
      convDirs = fs
        .readdirSync(rootReal, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith("."))
        .map((d) => ({
          name: d.name,
          mtimeMs: fs.statSync(path.join(rootReal, d.name)).mtimeMs,
        }))
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, 20)
        .map((d) => d.name);
    }

    for (const conv of convDirs) {
      const convPath = path.join(rootReal, conv);
      let entries;
      try {
        entries = fs.readdirSync(convPath, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (entry.name.startsWith(".") || BLOCKED_FILENAME_RE.test(entry.name)) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (!ALLOWED_ARTIFACT_EXTS.has(ext)) continue;

        const fullPath = path.join(convPath, entry.name);
        try {
          const real = fs.realpathSync(fullPath);
          if (!real.startsWith(rootReal + path.sep)) continue;
          const stat = fs.statSync(real);
          results.push({
            artifact_path: `${conv}/${entry.name}`,
            conversation_id: conv,
            filename: entry.name,
            bytes: stat.size,
            modified_at: stat.mtime.toISOString(),
          });
        } catch {
          continue;
        }
      }
    }

    results.sort((a, b) => String(b.modified_at).localeCompare(String(a.modified_at)));
    return results.slice(0, maxItems);
  }

  readArtifact({ artifact_path, max_bytes = DEFAULT_MAX_READ_BYTES }) {
    if (!artifact_path || typeof artifact_path !== "string") {
      throw new Error("artifact_path is required (format: <conversation_id>/<filename>)");
    }
    if (artifact_path.includes("..") || path.isAbsolute(artifact_path)) {
      throw new Error("Path traversal or absolute paths are forbidden");
    }
    if (!fs.existsSync(this.brainDir)) {
      throw new Error(`Antigravity brain directory not found: ${this.brainDir}`);
    }

    const rootReal = fs.realpathSync(this.brainDir);
    const candidate = path.resolve(rootReal, artifact_path);
    if (!candidate.startsWith(rootReal + path.sep)) {
      throw new Error("Access denied: path escapes Antigravity brain root");
    }

    const basename = path.basename(candidate);
    if (basename.startsWith(".") || BLOCKED_FILENAME_RE.test(basename)) {
      throw new Error("Access denied: blocked sensitive filename");
    }
    const ext = path.extname(basename).toLowerCase();
    if (!ALLOWED_ARTIFACT_EXTS.has(ext)) {
      throw new Error(`Access denied: unsupported file extension (${ext})`);
    }
    if (!fs.existsSync(candidate)) {
      throw new Error(`Artifact not found: ${artifact_path}`);
    }

    const realTarget = fs.realpathSync(candidate);
    if (!realTarget.startsWith(rootReal + path.sep)) {
      throw new Error("Access denied: symlink escapes Antigravity brain root");
    }

    const stat = fs.statSync(realTarget);
    if (!stat.isFile()) {
      throw new Error("Target is not a regular file");
    }

    const cap = Math.max(1024, Math.min(Number(max_bytes) || DEFAULT_MAX_READ_BYTES, HARD_MAX_READ_BYTES));
    const raw = fs.readFileSync(realTarget, "utf8");
    const redacted = redactSecrets(raw);
    const safeText = redacted.text;
    const totalBytes = Buffer.byteLength(safeText, "utf8");
    const redactionField = redacted.redactions > 0 ? { redactions: redacted.redactions } : {};

    if (totalBytes <= cap) {
      return {
        artifact_path,
        bytes: totalBytes,
        truncated: false,
        content: safeText,
        ...redactionField,
      };
    }

    const half = Math.floor(cap / 2);
    const head = safeText.slice(0, half);
    const tail = safeText.slice(-half);
    return {
      artifact_path,
      bytes: totalBytes,
      truncated: true,
      content: `${head}\n\n... [TRUNCATED BY HEAD & TAIL GUARD: ${totalBytes} bytes total, cap ${cap} bytes] ...\n\n${tail}`,
      ...redactionField,
    };
  }

  writeArtifact({ conversation_id = "claude-shared", filename, content, overwrite = true } = {}) {
    if (!conversation_id || !SAFE_KEY_RE.test(conversation_id)) {
      throw new Error("Invalid conversation_id format");
    }
    if (!filename || typeof filename !== "string" || filename.includes("/") || filename.includes("\\") || filename.includes("..")) {
      throw new Error("Invalid filename (must be a clean filename without path separators)");
    }
    if (filename.startsWith(".") || BLOCKED_FILENAME_RE.test(filename)) {
      throw new Error("Access denied: blocked sensitive filename");
    }
    const ext = path.extname(filename).toLowerCase();
    if (!ALLOWED_ARTIFACT_EXTS.has(ext)) {
      throw new Error(`Unsupported artifact extension (${ext}). Allowed: ${[...ALLOWED_ARTIFACT_EXTS].join(", ")}`);
    }
    if (typeof content !== "string") {
      throw new Error("content must be a string");
    }
    if (content.length > MAX_PAYLOAD_CHARS) {
      throw new Error(`content exceeds max length of ${MAX_PAYLOAD_CHARS} characters`);
    }

    fs.mkdirSync(this.brainDir, { recursive: true });
    const rootReal = fs.realpathSync(this.brainDir);
    const convDir = path.join(rootReal, conversation_id);
    fs.mkdirSync(convDir, { recursive: true });

    const realConv = fs.realpathSync(convDir);
    if (!realConv.startsWith(rootReal + path.sep)) {
      throw new Error("Access denied: conversation directory escapes brain root");
    }

    const target = path.join(realConv, filename);
    if (fs.existsSync(target) && !overwrite) {
      throw new Error(`Artifact already exists and overwrite=false: ${conversation_id}/${filename}`);
    }

    const tmp = `${target}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
    fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o644 });
    fs.renameSync(tmp, target);

    const bytes = Buffer.byteLength(content, "utf8");
    this.appendEvent("artifact_written", { artifact_path: `${conversation_id}/${filename}`, bytes });

    return {
      ok: true,
      artifact_path: `${conversation_id}/${filename}`,
      full_path: target,
      bytes,
    };
  }
}
