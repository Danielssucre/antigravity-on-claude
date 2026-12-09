import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { redactSecrets } from "./redact.mjs";

const PRUNED_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".next",
  ".nuxt",
  "dist",
  "build",
  "coverage",
  ".cache",
  ".npm",
  ".pnpm-store",
  ".yarn",
  ".pyenv",
  ".cargo",
  ".rustup",
  ".Trash",
  "Library",
]);

// Paths relative to $HOME (or segments) that are strictly off-limits for read/write
const BLOCKED_PATH_SEGMENTS = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  "Keychains",
  "Cookies",
]);

const BLOCKED_FILENAME_RE =
  /(^\.env(\..+)?$|^auth\.json$|^credentials\.json$|^client_secret.*\.json$|^id_(rsa|ed25519|ecdsa)(\.pub)?$|\.(pem|key|p12|pfx|kdbx)$)/i;

const DANGEROUS_CMD_RE =
  /(\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(\/|~|\$HOME|\.\.)|\bmkfs\b|\bdd\s+if=|\bshutdown\b|\breboot\b|\bhalt\b|\bsecurity\s+find-(generic|internet)-password\b|\/\.ssh\b|\/Keychains\b)/i;

const DEFAULT_READ_BYTES = 16 * 1024;
const HARD_MAX_READ_BYTES = 256 * 1024;
const MAX_WRITE_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_GREP_FILE_BYTES = 1024 * 1024; // 1 MB
const DEFAULT_CMD_TIMEOUT_MS = 15_000;
const MAX_CMD_TIMEOUT_MS = 60_000;
const MAX_CMD_OUTPUT_BYTES = 64 * 1024;

function resolveHome(p) {
  if (!p) return os.homedir();
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function headTailTruncate(text, maxBytes = DEFAULT_READ_BYTES) {
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= maxBytes) {
    return { text, truncated: false, totalBytes };
  }
  const half = Math.floor(maxBytes / 2);
  const head = text.slice(0, half);
  const tail = text.slice(-half);
  return {
    text: `${head}\n\n... [TRUNCATED BY HEAD & TAIL GUARD: ${totalBytes} bytes total, cap ${maxBytes} bytes] ...\n\n${tail}`,
    truncated: true,
    totalBytes,
  };
}

function isLikelyBinary(buffer) {
  const checkLen = Math.min(buffer.length, 4096);
  for (let i = 0; i < checkLen; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

export class WorkspaceOps {
  constructor(options = {}) {
    const rootEnv = options.workspaceRoot || process.env.ANTIGRAVITY_WORKSPACE_ROOT || os.homedir();
    this.workspaceRoot = fs.realpathSync(path.resolve(resolveHome(rootEnv)));
    this.onAudit = typeof options.onAudit === "function" ? options.onAudit : () => {};
    this.snapshots = options.snapshots || null;
  }

  /**
   * Resolves a user-supplied path and verifies it stays strictly within workspaceRoot
   * and does not touch blocked credential files or directories.
   */
  resolveSafePath(inputPath, { mustExist = true, allowRoot = false } = {}) {
    if (!inputPath || typeof inputPath !== "string") {
      throw new Error("path is required and must be a non-empty string");
    }

    const trimmed = inputPath.trim();
    const expanded =
      trimmed === "~"
        ? this.workspaceRoot
        : trimmed.startsWith("~/")
          ? path.join(this.workspaceRoot, trimmed.slice(2))
          : trimmed;

    const rawCandidate = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(this.workspaceRoot, expanded);

    // Canonicalize the deepest existing parent directory (handles macOS /var -> /private/var, /tmp -> /private/tmp)
    // while keeping the leaf name intact so leaf symlinks are explicitly inspected below.
    let ancestor = rawCandidate === "/" ? "/" : path.dirname(rawCandidate);
    while (!fs.existsSync(ancestor)) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    const realAncestor = fs.existsSync(ancestor) ? fs.realpathSync(ancestor) : ancestor;
    const relFromAncestor = path.relative(ancestor, rawCandidate);
    const candidate = relFromAncestor ? path.join(realAncestor, relFromAncestor) : realAncestor;

    if (candidate !== this.workspaceRoot && !candidate.startsWith(this.workspaceRoot + path.sep)) {
      throw new Error(`Access denied: path escapes workspace root (${this.workspaceRoot})`);
    }
    if (!allowRoot && candidate === this.workspaceRoot && !mustExist) {
      throw new Error("Access denied: cannot overwrite workspace root");
    }

    // Check relative path segments against credential firewall
    const rel = path.relative(this.workspaceRoot, candidate);
    const segments = rel ? rel.split(path.sep) : [];
    for (const seg of segments) {
      if (BLOCKED_PATH_SEGMENTS.has(seg)) {
        throw new Error(`Access denied: protected directory '${seg}'`);
      }
    }
    if (segments[0] === "Library" && (segments[1] === "Safari" || segments[1] === "Keychains" || segments[1] === "Cookies")) {
      throw new Error("Access denied: protected macOS Library path");
    }

    const base = path.basename(candidate);
    if (rel && BLOCKED_FILENAME_RE.test(base)) {
      throw new Error(`Access denied: protected sensitive filename '${base}'`);
    }

    if (mustExist) {
      if (!fs.existsSync(candidate)) {
        throw new Error(`Path not found: ${candidate}`);
      }
      const real = fs.realpathSync(candidate);
      if (real !== this.workspaceRoot && !real.startsWith(this.workspaceRoot + path.sep)) {
        throw new Error("Access denied: symlink escapes workspace root");
      }
      const realBase = path.basename(real);
      if (real !== this.workspaceRoot && BLOCKED_FILENAME_RE.test(realBase)) {
        throw new Error(`Access denied: symlink targets sensitive file '${realBase}'`);
      }
      return real;
    }

    return candidate;
  }

  listProjects({ query = "", max_depth = 3, limit = 50 } = {}) {
    const depthCap = Math.max(1, Math.min(Number(max_depth) || 3, 4));
    const maxItems = Math.max(1, Math.min(Number(limit) || 50, 200));
    const needle = String(query || "").trim().toLowerCase();
    const projects = [];

    const readGitHead = (gitDir) => {
      try {
        const headRaw = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
        if (headRaw.startsWith("ref: refs/heads/")) return headRaw.slice("ref: refs/heads/".length);
        return headRaw.slice(0, 12);
      } catch {
        return "unknown";
      }
    };

    const readGitRemote = (gitDir) => {
      try {
        const cfg = fs.readFileSync(path.join(gitDir, "config"), "utf8");
        const m = cfg.match(/url\s*=\s*(.+)/);
        if (!m) return "";
        // Strip any embedded credentials from URLs just in case
        return m[1].trim().replace(/\/\/[^/@]+@/, "//");
      } catch {
        return "";
      }
    };

    const walk = (dir, depth) => {
      if (depth > depthCap) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }

      const hasGit = entries.some((e) => e.isDirectory() && e.name === ".git");
      const hasPkg = entries.some(
        (e) => e.isFile() && (e.name === "package.json" || e.name === "pyproject.toml" || e.name === "Cargo.toml" || e.name === "go.mod")
      );

      if (dir !== this.workspaceRoot && (hasGit || hasPkg)) {
        const name = path.basename(dir);
        if (!needle || name.toLowerCase().includes(needle) || dir.toLowerCase().includes(needle)) {
          let mtime = null;
          try {
            mtime = fs.statSync(dir).mtime.toISOString();
          } catch {}
          const gitDir = path.join(dir, ".git");
          projects.push({
            name,
            path: dir,
            is_git_repo: hasGit,
            git_branch: hasGit ? readGitHead(gitDir) : null,
            git_remote: hasGit ? readGitRemote(gitDir) : "",
            modified_at: mtime,
          });
        }
        // Don't recurse inside a detected git repo unless needed
        if (hasGit) return;
      }

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith(".") || PRUNED_DIRS.has(entry.name) || BLOCKED_PATH_SEGMENTS.has(entry.name)) {
          continue;
        }
        walk(path.join(dir, entry.name), depth + 1);
      }
    };

    walk(this.workspaceRoot, 0);
    projects.sort((a, b) => String(b.modified_at || "").localeCompare(String(a.modified_at || "")));
    return {
      workspace_root: this.workspaceRoot,
      count: Math.min(projects.length, maxItems),
      total_found: projects.length,
      projects: projects.slice(0, maxItems),
    };
  }

  listDir({ path: dirPath = "~", show_hidden = false, limit = 200 } = {}) {
    const resolved = this.resolveSafePath(dirPath, { mustExist: true, allowRoot: true });
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      throw new Error(`Not a directory: ${resolved}`);
    }

    const maxItems = Math.max(1, Math.min(Number(limit) || 200, 500));
    const rawEntries = fs.readdirSync(resolved, { withFileTypes: true });
    const items = [];

    for (const entry of rawEntries) {
      if (!show_hidden && entry.name.startsWith(".")) continue;
      if (BLOCKED_PATH_SEGMENTS.has(entry.name) || BLOCKED_FILENAME_RE.test(entry.name)) continue;

      const full = path.join(resolved, entry.name);
      try {
        const st = fs.lstatSync(full);
        items.push({
          name: entry.name,
          type: st.isDirectory() ? "directory" : st.isSymbolicLink() ? "symlink" : "file",
          bytes: st.isFile() ? st.size : null,
          modified_at: st.mtime.toISOString(),
        });
      } catch {
        continue;
      }
    }

    items.sort((a, b) => {
      if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    return {
      path: resolved,
      total_entries: items.length,
      entries: items.slice(0, maxItems),
    };
  }

  findFiles({ directory = "~", pattern = "", max_depth = 5, limit = 50 } = {}) {
    const startDir = this.resolveSafePath(directory, { mustExist: true, allowRoot: true });
    const depthCap = Math.max(1, Math.min(Number(max_depth) || 5, 10));
    const maxItems = Math.max(1, Math.min(Number(limit) || 50, 200));

    // Convert simple glob (*, ?) or substring into a RegExp
    const pat = String(pattern || "*").trim();
    const hasGlob = pat.includes("*") || pat.includes("?");
    const regexStr = hasGlob
      ? "^" +
        pat
          .replace(/[.+^${}()|[\]\\]/g, "\\$&")
          .replace(/\*/g, ".*")
          .replace(/\?/g, ".") +
        "$"
      : pat.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const matcher = new RegExp(regexStr, "i");

    const matches = [];

    const walk = (dir, depth) => {
      if (depth > depthCap || matches.length >= maxItems) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        if (matches.length >= maxItems) break;
        if (BLOCKED_PATH_SEGMENTS.has(entry.name) || BLOCKED_FILENAME_RE.test(entry.name)) continue;
        if (entry.isDirectory() && PRUNED_DIRS.has(entry.name)) continue;

        const full = path.join(dir, entry.name);
        if (matcher.test(entry.name)) {
          try {
            const st = fs.lstatSync(full);
            matches.push({
              path: full,
              type: st.isDirectory() ? "directory" : "file",
              bytes: st.isFile() ? st.size : null,
              modified_at: st.mtime.toISOString(),
            });
          } catch {}
        }

        if (entry.isDirectory() && !entry.name.startsWith(".")) {
          walk(full, depth + 1);
        }
      }
    };

    walk(startDir, 0);
    return {
      directory: startDir,
      pattern: pat,
      count: matches.length,
      matches,
    };
  }

  grepSearch({
    search_path,
    query,
    is_regex = false,
    case_insensitive = true,
    file_ext = "",
    limit = 50,
  } = {}) {
    if (!query || typeof query !== "string") {
      throw new Error("query is required and must be a non-empty string");
    }
    const target = this.resolveSafePath(search_path || "~", { mustExist: true, allowRoot: true });
    const maxItems = Math.max(1, Math.min(Number(limit) || 50, 200));
    const extFilter = file_ext
      ? file_ext.startsWith(".")
        ? file_ext.toLowerCase()
        : `.${file_ext.toLowerCase()}`
      : "";

    const flags = case_insensitive ? "i" : "";
    const regex = is_regex
      ? new RegExp(query, flags)
      : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);

    const results = [];
    let totalRedactions = 0;

    const scanFile = (filePath) => {
      if (results.length >= maxItems) return;
      if (extFilter && path.extname(filePath).toLowerCase() !== extFilter) return;
      if (BLOCKED_FILENAME_RE.test(path.basename(filePath))) return;

      let stat;
      try {
        stat = fs.statSync(filePath);
      } catch {
        return;
      }
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_GREP_FILE_BYTES) return;

      let buf;
      try {
        buf = fs.readFileSync(filePath);
      } catch {
        return;
      }
      if (isLikelyBinary(buf)) return;

      const lines = buf.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (regex.test(lines[i])) {
          const red = redactSecrets(lines[i]);
          totalRedactions += red.redactions;
          results.push({
            file: filePath,
            line: i + 1,
            content: red.text.slice(0, 300),
          });
          if (results.length >= maxItems) break;
        }
      }
    };

    const walk = (dir, depth) => {
      if (depth > 8 || results.length >= maxItems) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (results.length >= maxItems) break;
        if (entry.name.startsWith(".") || PRUNED_DIRS.has(entry.name) || BLOCKED_PATH_SEGMENTS.has(entry.name)) {
          continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, depth + 1);
        } else if (entry.isFile()) {
          scanFile(full);
        }
      }
    };

    const st = fs.statSync(target);
    if (st.isFile()) {
      scanFile(target);
    } else if (st.isDirectory()) {
      walk(target, 0);
    }

    return {
      search_path: target,
      query,
      count: results.length,
      matches: results,
      ...(totalRedactions > 0 ? { redactions: totalRedactions } : {}),
    };
  }

  readFile({
    path: filePath,
    start_line,
    end_line,
    line_numbers = true,
    max_bytes = DEFAULT_READ_BYTES,
  } = {}) {
    const resolved = this.resolveSafePath(filePath, { mustExist: true });
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      throw new Error(`Target is not a regular file: ${resolved}`);
    }

    const buf = fs.readFileSync(resolved);
    if (isLikelyBinary(buf)) {
      throw new Error(`Binary file cannot be read as text (${stat.size} bytes): ${resolved}`);
    }

    const raw = buf.toString("utf8");
    const allLines = raw.split(/\r?\n/);
    const totalLines = allLines.length;

    const sLine = start_line ? Math.max(1, Math.min(Number(start_line), totalLines)) : 1;
    const eLine = end_line ? Math.max(sLine, Math.min(Number(end_line), totalLines)) : totalLines;

    const sliced = allLines.slice(sLine - 1, eLine);
    const formatted = line_numbers
      ? sliced.map((line, idx) => `${sLine + idx}: ${line}`).join("\n")
      : sliced.join("\n");

    const redacted = redactSecrets(formatted);
    const cap = Math.max(1024, Math.min(Number(max_bytes) || DEFAULT_READ_BYTES, HARD_MAX_READ_BYTES));
    const guarded = headTailTruncate(redacted.text, cap);

    return {
      path: resolved,
      total_lines: totalLines,
      start_line: sLine,
      end_line: eLine,
      bytes: stat.size,
      truncated: guarded.truncated,
      content: guarded.text,
      ...(redacted.redactions > 0 ? { redactions: redacted.redactions } : {}),
    };
  }

  writeFile({ path: filePath, content, overwrite = true, append = false } = {}) {
    if (typeof content !== "string") {
      throw new Error("content must be a string");
    }
    const byteLen = Buffer.byteLength(content, "utf8");
    if (byteLen > MAX_WRITE_BYTES) {
      throw new Error(`content exceeds maximum write size of ${MAX_WRITE_BYTES} bytes`);
    }
    if (overwrite && append) {
      throw new Error("Cannot combine overwrite=true and append=true");
    }

    const target = this.resolveSafePath(filePath, { mustExist: false });
    const exists = fs.existsSync(target);

    if (exists) {
      // Also verify existing target isn't an escaping symlink
      this.resolveSafePath(filePath, { mustExist: true });
      if (!overwrite && !append) {
        throw new Error(`File already exists and overwrite=false: ${target}`);
      }
    }

    const snap = this.snapshots
      ? this.snapshots.capture({ tool: "antigravity_write_file", paths: [target] })
      : null;

    const dir = path.dirname(target);
    fs.mkdirSync(dir, { recursive: true });

    if (append) {
      fs.appendFileSync(target, content, { encoding: "utf8" });
    } else {
      const tmp = `${target}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
      fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o644 });
      fs.renameSync(tmp, target);
    }

    if (snap) this.snapshots.finalize(snap.id);

    const finalStat = fs.statSync(target);
    this.onAudit("file_written", {
      path: target,
      action: append ? "append" : exists ? "overwrite" : "create",
      bytes: finalStat.size,
      ...(snap ? { snapshot_id: snap.id } : {}),
    });

    return {
      ok: true,
      path: target,
      action: append ? "appended" : exists ? "overwritten" : "created",
      bytes: finalStat.size,
      lines: content.split(/\r?\n/).length,
      snapshot_id: snap ? snap.id : null,
    };
  }

  editFile({ path: filePath, target_content, replacement_content, allow_multiple = false } = {}) {
    if (typeof target_content !== "string" || target_content.length === 0) {
      throw new Error("target_content must be a non-empty string");
    }
    if (typeof replacement_content !== "string") {
      throw new Error("replacement_content must be a string");
    }

    const resolved = this.resolveSafePath(filePath, { mustExist: true });
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      throw new Error(`Not a regular file: ${resolved}`);
    }

    const original = fs.readFileSync(resolved, "utf8");
    const parts = original.split(target_content);
    const occurrences = parts.length - 1;

    if (occurrences === 0) {
      throw new Error("target_content was not found in the file (check exact whitespace and lines)");
    }
    if (occurrences > 1 && !allow_multiple) {
      throw new Error(
        `target_content matched ${occurrences} occurrences; provide more surrounding context or set allow_multiple=true`
      );
    }

    const updated = allow_multiple
      ? parts.join(replacement_content)
      : original.replace(target_content, () => replacement_content);

    const snap = this.snapshots
      ? this.snapshots.capture({ tool: "antigravity_edit_file", paths: [resolved] })
      : null;

    const tmp = `${resolved}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
    fs.writeFileSync(tmp, updated, { encoding: "utf8", mode: stat.mode });
    fs.renameSync(tmp, resolved);

    if (snap) this.snapshots.finalize(snap.id);

    this.onAudit("file_edited", {
      path: resolved,
      replacements: allow_multiple ? occurrences : 1,
      bytes_before: Buffer.byteLength(original, "utf8"),
      bytes_after: Buffer.byteLength(updated, "utf8"),
      ...(snap ? { snapshot_id: snap.id } : {}),
    });

    return {
      ok: true,
      path: resolved,
      replacements: allow_multiple ? occurrences : 1,
      total_lines: updated.split(/\r?\n/).length,
      bytes: Buffer.byteLength(updated, "utf8"),
      snapshot_id: snap ? snap.id : null,
    };
  }

  mkdirOrMove({ action, path: targetPath, dest_path } = {}) {
    if (action === "mkdir") {
      const target = this.resolveSafePath(targetPath, { mustExist: false });
      fs.mkdirSync(target, { recursive: true });
      this.onAudit("dir_created", { path: target });
      return { ok: true, action: "mkdir", path: target };
    }

    if (action === "move") {
      const src = this.resolveSafePath(targetPath, { mustExist: true });
      const dst = this.resolveSafePath(dest_path, { mustExist: false });
      if (fs.existsSync(dst)) {
        throw new Error(`Destination already exists: ${dst}`);
      }

      let snap = null;
      if (this.snapshots) {
        const srcStat = fs.lstatSync(src);
        let snapPaths = [src, dst];
        if (srcStat.isDirectory()) {
          const collected = [];
          const walkFiles = (curDir) => {
            for (const ent of fs.readdirSync(curDir, { withFileTypes: true })) {
              const fullSrc = path.join(curDir, ent.name);
              if (ent.isDirectory()) {
                walkFiles(fullSrc);
              } else if (ent.isFile()) {
                const rel = path.relative(src, fullSrc);
                collected.push(fullSrc, path.join(dst, rel));
              }
            }
          };
          walkFiles(src);
          if (collected.length > 0) snapPaths = collected;
        }
        snap = this.snapshots.capture({ tool: "antigravity_mkdir_or_move", paths: snapPaths });
      }

      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(src, dst);

      if (snap) this.snapshots.finalize(snap.id);

      this.onAudit("path_moved", { from: src, to: dst, ...(snap ? { snapshot_id: snap.id } : {}) });
      return { ok: true, action: "move", from: src, to: dst, snapshot_id: snap ? snap.id : null };
    }

    throw new Error("action must be 'mkdir' or 'move'");
  }

  runCommand({ command, cwd = "~", timeout_ms = DEFAULT_CMD_TIMEOUT_MS } = {}) {
    if (!command || typeof command !== "string" || !command.trim()) {
      throw new Error("command is required and must be a non-empty string");
    }
    if (DANGEROUS_CMD_RE.test(command)) {
      throw new Error("Command blocked by safety firewall (destructive or credential-harvesting pattern detected)");
    }

    const workingDir = this.resolveSafePath(cwd, { mustExist: true, allowRoot: true });
    if (!fs.statSync(workingDir).isDirectory()) {
      throw new Error(`cwd is not a directory: ${workingDir}`);
    }

    const timeout = Math.max(500, Math.min(Number(timeout_ms) || DEFAULT_CMD_TIMEOUT_MS, MAX_CMD_TIMEOUT_MS));
    const startedAt = Date.now();

    return new Promise((resolve) => {
      const child = spawn("/bin/zsh", ["-lc", command], {
        cwd: workingDir,
        env: {
          ...process.env,
          CI: "true",
          GIT_TERMINAL_PROMPT: "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

      const outChunks = [];
      const errChunks = [];
      let outLen = 0;
      let errLen = 0;
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeout);

      child.stdout.on("data", (chunk) => {
        if (outLen < MAX_CMD_OUTPUT_BYTES * 2) {
          outChunks.push(chunk);
          outLen += chunk.length;
        }
      });

      child.stderr.on("data", (chunk) => {
        if (errLen < MAX_CMD_OUTPUT_BYTES * 2) {
          errChunks.push(chunk);
          errLen += chunk.length;
        }
      });

      child.on("close", (code, signal) => {
        clearTimeout(timer);
        const duration_ms = Date.now() - startedAt;
        const rawOut = Buffer.concat(outChunks).toString("utf8");
        const rawErr = Buffer.concat(errChunks).toString("utf8");
        const outRed = redactSecrets(rawOut);
        const errRed = redactSecrets(rawErr);
        const totalRedactions = outRed.redactions + errRed.redactions;
        const outGuard = headTailTruncate(outRed.text, MAX_CMD_OUTPUT_BYTES);
        const errGuard = headTailTruncate(errRed.text, MAX_CMD_OUTPUT_BYTES);

        this.onAudit("command_executed", {
          cwd: workingDir,
          command: redactSecrets(command).text.slice(0, 300),
          exit_code: code,
          timed_out: timedOut,
          duration_ms,
        });

        resolve({
          ok: !timedOut && code === 0,
          command: redactSecrets(command).text,
          cwd: workingDir,
          exit_code: code,
          signal: signal || null,
          timed_out: timedOut,
          duration_ms,
          truncated: outGuard.truncated || errGuard.truncated,
          stdout: outGuard.text,
          stderr: errGuard.text,
          ...(totalRedactions > 0 ? { redactions: totalRedactions } : {}),
        });
      });

      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({
          ok: false,
          command: redactSecrets(command).text,
          cwd: workingDir,
          exit_code: -1,
          timed_out: false,
          duration_ms: Date.now() - startedAt,
          stdout: "",
          stderr: err.message,
        });
      });
    });
  }
}
