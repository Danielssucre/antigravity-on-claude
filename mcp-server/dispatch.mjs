// Despacho de tareas a agentes de Antigravity (CLI `agy`) con control de cuota.
// Flujo: leer cuota -> decidir (router) -> crear tarea en el bus -> lanzar agy -p
//        -> guardar salida completa en disco -> devolver solo un digest corto.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { COMPLEXITIES, decide, parseUsage, routesFromEnv } from "./router.mjs";

// "auto" queda fuera a proposito: dispatch nunca da permisos totales al agente.
const ALLOWED_MODES = new Set(["plan", "accept-edits"]);
const MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,80}$/;
const MAX_PROMPT_CHARS = 100_000;
const DEFAULT_TIMEOUT_S = 240;
const MAX_TIMEOUT_S = 900;
const DEFAULT_DIGEST_CHARS = 4000;
const MAX_PROCESS_OUTPUT = 2 * 1024 * 1024;

// agy en modo headless NO puede pedir permisos: lo que no este permitido se auto-deniega y el
// agente termina con respuesta vacia. Por eso se pasa una lista minima de comandos de solo lectura
// via --settings (solo para esa sesion, nunca se guarda) en vez de --dangerously-skip-permissions.
export const DEFAULT_ALLOW_COMMANDS = ["ls", "wc", "grep", "head", "tail"];
const COMMAND_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,40}$/;
const BLOCKED_ALLOW_COMMANDS = new Set([
  "rm", "rmdir", "sudo", "su", "dd", "mkfs", "chmod", "chown", "curl", "wget", "ssh", "scp", "nc", "ncat",
  "sh", "bash", "zsh", "fish", "eval", "exec", "kill", "killall", "shutdown", "reboot", "osascript",
]);

export function buildAllowList(extra = []) {
  if (!Array.isArray(extra)) throw new Error("allow_commands must be an array");
  const names = [];
  for (const raw of [...DEFAULT_ALLOW_COMMANDS, ...extra]) {
    const name = String(raw);
    if (!COMMAND_NAME_RE.test(name)) throw new Error(`invalid command name in allow_commands: ${name}`);
    if (BLOCKED_ALLOW_COMMANDS.has(name.toLowerCase())) throw new Error(`command not allowed in allow_commands: ${name}`);
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

export function resolveAgyBin(env = process.env) {
  if (env.AGY_BIN) return env.AGY_BIN;
  // El servidor MCP suele arrancar sin el PATH del shell interactivo: probamos rutas conocidas.
  const known = [
    path.join(os.homedir(), ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
  ];
  for (const c of known) {
    if (fs.existsSync(c)) return c;
  }
  for (const dir of String(env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, "agy");
    if (fs.existsSync(candidate)) return candidate;
  }
  return "agy";
}

function runProcess(bin, args, { cwd, timeoutMs, env = process.env }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      resolve({ code: -1, out: "", err: err.message, timedOut: false });
      return;
    }
    let out = "";
    let err = "";
    let timedOut = false;
    child.stdout.on("data", (d) => {
      if (out.length < MAX_PROCESS_OUTPUT) out += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      if (err.length < MAX_PROCESS_OUTPUT) err += d.toString("utf8");
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 3000).unref();
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out, err: e.message, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, err, timedOut });
    });
  });
}

/** Lee y parsea `agy usage`. Nunca lanza: si falla devuelve ok:false y usage vacio. */
export async function readUsage({ bin = resolveAgyBin(), timeoutMs = 25_000 } = {}) {
  const res = await runProcess(bin, ["usage"], { cwd: os.homedir(), timeoutMs });
  const usage = parseUsage(res.out);
  const hasData = Boolean(usage.gemini.weekly || usage.claude_gpt.weekly);
  return {
    ok: res.code === 0 && hasData,
    usage,
    raw: res.out.trim(),
    error: res.code === 0 && hasData ? null : res.timedOut ? "timeout leyendo agy usage" : res.err.trim() || "salida de agy usage no reconocida",
  };
}

/** Vista previa de la decision para cada nivel de complejidad (no gasta cuota de modelo). */
export async function getQuota(deps = {}) {
  const read = deps.readUsage || readUsage;
  const u = await read();
  const routes = routesFromEnv();
  const preview = {};
  for (const c of COMPLEXITIES) {
    const d = decide({ usage: u.usage, complexity: c, routes });
    preview[c] = { action: d.action, model: d.model || null, reason: d.reason };
  }
  return { ok: u.ok, error: u.error, usage: u.usage, decision_preview: preview, read_at: new Date().toISOString() };
}

function wrapPrompt(prompt, maxWords) {
  return [
    prompt.trim(),
    "",
    "---",
    `FORMATO DE RESPUESTA (obligatorio, maximo ${maxWords} palabras):`,
    "1) RESULTADO: lo que lograste, en 1-3 lineas.",
    "2) ARCHIVOS: rutas modificadas o relevantes.",
    "3) VERIFICACION: comando o evidencia que comprueba el resultado.",
    "4) DUDAS: lo que no pudiste resolver.",
    "No pegues codigo extenso ni archivos completos: indica rutas.",
  ].join("\n");
}

// agy puede imprimir avisos (p. ej. "jetski: no output produced...") ANTES del JSON.
// Devuelve { parsed, prefix } donde prefix es el texto previo al JSON.
export function parseAgyJson(stdout) {
  const text = String(stdout || "").trim();
  if (!text) return { parsed: null, prefix: "" };
  try {
    return { parsed: JSON.parse(text), prefix: "" };
  } catch {
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const obj = JSON.parse(lines[i]);
        if (obj && typeof obj === "object") return { parsed: obj, prefix: lines.slice(0, i).join("\n").trim() };
      } catch {
        // seguir buscando hacia arriba
      }
    }
    return { parsed: null, prefix: text };
  }
}

/** Ejecuta un agente de Antigravity en modo no interactivo. Nunca lanza. */
export async function runAgy({
  prompt,
  model,
  cwd,
  mode = "plan",
  timeoutS = DEFAULT_TIMEOUT_S,
  addDirs = [],
  sandbox = true,
  allowCommands = [],
  bin = resolveAgyBin(),
}) {
  const allow = buildAllowList(allowCommands);
  const settings = JSON.stringify({ permissions: { allow: allow.map((c) => `command(${c})`) } });
  const args = ["-p", prompt, "--model", model, "--mode", mode, "--output-format", "json", "--settings", settings];
  if (sandbox) args.push("--sandbox");
  for (const d of addDirs) args.push("--add-dir", d);

  const res = await runProcess(bin, args, { cwd, timeoutMs: timeoutS * 1000 });
  const { parsed, prefix } = parseAgyJson(res.out);

  if (!parsed) {
    return {
      ok: false,
      status: res.timedOut ? "TIMEOUT" : "ERROR",
      response: "",
      error: res.timedOut ? `agy excedio ${timeoutS}s` : (res.err.trim() || res.out.trim() || `agy salio con codigo ${res.code}`).slice(0, 2000),
      usage: null,
      denied_actions: [],
    };
  }

  const response = typeof parsed.response === "string" ? parsed.response : "";
  const denied = Array.isArray(parsed.denied_actions) ? parsed.denied_actions : [];
  const success = parsed.status === "SUCCESS";
  // Un "SUCCESS" con respuesta vacia es un fallo silencioso (gasto cuota sin resultado): se reporta como tal.
  const empty = success && response.trim() === "";

  let error = null;
  if (!success) {
    error = String(parsed.error || parsed.status || "fallo desconocido").slice(0, 2000);
  } else if (empty) {
    const names = denied.map((d) => d.display_name || d.action).filter(Boolean);
    error =
      names.length > 0
        ? `El agente termino sin respuesta porque se denegaron permisos (${names.join(", ")}). Reintenta con allow_commands con los comandos necesarios. ${prefix}`.trim().slice(0, 2000)
        : `El agente termino sin respuesta. ${prefix}`.trim().slice(0, 2000);
  }

  return {
    ok: success && !empty,
    status: empty ? "EMPTY_RESPONSE" : parsed.status || "UNKNOWN",
    response,
    conversation_id: parsed.conversation_id || null,
    duration_seconds: parsed.duration_seconds ?? null,
    num_turns: parsed.num_turns ?? null,
    usage: parsed.usage || null,
    denied_actions: denied,
    error,
  };
}

function makeDigest(text, maxChars, outputPath) {
  const clean = String(text || "").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}\n\n[digest truncado a ${maxChars} caracteres; salida completa en ${outputPath}]`;
}

/**
 * Orquesta una delegacion completa. `deps` permite inyectar readUsage/runAgy en tests.
 */
export async function dispatchTask(store, args = {}, deps = {}) {
  const {
    title,
    prompt,
    complexity = "standard",
    cwd = "~",
    mode = "plan",
    model,
    force = false,
    wait = true,
    timeout_s = DEFAULT_TIMEOUT_S,
    max_digest_chars = DEFAULT_DIGEST_CHARS,
    add_dirs = [],
    allow_commands = [],
  } = args;

  if (!title || typeof title !== "string" || !title.trim()) throw new Error("title is required");
  if (!prompt || typeof prompt !== "string" || !prompt.trim()) throw new Error("prompt is required");
  if (prompt.length > MAX_PROMPT_CHARS) throw new Error(`prompt exceeds ${MAX_PROMPT_CHARS} characters`);
  if (!COMPLEXITIES.includes(complexity)) throw new Error(`complexity must be one of: ${COMPLEXITIES.join(", ")}`);
  if (!ALLOWED_MODES.has(mode)) {
    throw new Error(`mode must be one of: ${[...ALLOWED_MODES].join(", ")} ('auto' is intentionally not allowed)`);
  }
  if (model !== undefined && !MODEL_RE.test(String(model))) throw new Error("invalid model id");
  if (!Array.isArray(add_dirs)) throw new Error("add_dirs must be an array");
  buildAllowList(allow_commands); // valida antes de crear la tarea o gastar cuota

  // Todas las rutas pasan por el mismo firewall que el resto de herramientas.
  const cwdReal = store.workspace.resolveSafePath(cwd);
  if (!fs.statSync(cwdReal).isDirectory()) throw new Error("cwd must be a directory");
  const addDirsReal = add_dirs.map((d) => store.workspace.resolveSafePath(String(d)));

  const timeoutS = Math.max(10, Math.min(Number(timeout_s) || DEFAULT_TIMEOUT_S, MAX_TIMEOUT_S));
  const digestChars = Math.max(500, Math.min(Number(max_digest_chars) || DEFAULT_DIGEST_CHARS, 20_000));

  const read = deps.readUsage || readUsage;
  const run = deps.runAgy || runAgy;

  const u = await read();
  const decision = decide({ usage: u.usage, complexity, force, routes: routesFromEnv(), model });

  if (decision.action !== "delegate") {
    store.appendEvent("dispatch_skipped", { title: title.slice(0, 200), complexity, action: decision.action, reason: decision.reason });
    return { dispatched: false, decision, usage_ok: u.ok, usage_error: u.error };
  }

  const task = store.sendTask({
    title,
    prompt,
    sender: "claude",
    recipient: "antigravity",
    priority: complexity === "hard" ? "high" : "normal",
    workspace: cwdReal,
    metadata: { via: "dispatch", complexity, model: decision.model, mode },
  });
  store.completeTask({ task_id: task.id, status: "in_progress", summary: "", completed_by: "claude" });
  store.appendEvent("dispatch_started", { id: task.id, model: decision.model, complexity, mode });

  const execute = async () => {
    try {
      const wrapped = wrapPrompt(prompt, Math.round(digestChars / 6));
      const res = await run({
        prompt: wrapped,
        model: decision.model,
        cwd: cwdReal,
        mode,
        timeoutS,
        addDirs: addDirsReal,
        allowCommands: allow_commands,
      });

      const outDir = path.join(store.bridgeDir, "outputs");
      fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
      const outputPath = path.join(outDir, `${task.id}.md`);
      fs.writeFileSync(outputPath, res.response || res.error || "", { encoding: "utf8", mode: 0o600 });

      const digest = res.ok ? makeDigest(res.response, digestChars, outputPath) : `FALLO (${res.status}): ${res.error || "sin detalle"}`;
      store.completeTask({
        task_id: task.id,
        status: res.ok ? "completed" : "failed",
        summary: digest,
        verification: JSON.stringify({
          model: decision.model,
          conversation_id: res.conversation_id || null,
          duration_seconds: res.duration_seconds ?? null,
          num_turns: res.num_turns ?? null,
          usage: res.usage,
          denied_actions: res.denied_actions || [],
          output_path: outputPath,
        }),
        completed_by: "antigravity",
      });
      store.appendEvent("dispatch_done", {
        id: task.id,
        ok: res.ok,
        model: decision.model,
        total_tokens: res.usage ? res.usage.total_tokens : null,
      });
      return {
        ok: res.ok,
        status: res.status,
        digest,
        usage: res.usage,
        denied_actions: res.denied_actions || [],
        output_path: outputPath,
        conversation_id: res.conversation_id || null,
      };
    } catch (err) {
      store.completeTask({ task_id: task.id, status: "failed", summary: `FALLO interno: ${err.message}`, completed_by: "antigravity" });
      store.appendEvent("dispatch_done", { id: task.id, ok: false, model: decision.model, error: err.message });
      return { ok: false, status: "ERROR", digest: `FALLO interno: ${err.message}`, usage: null, output_path: null };
    }
  };

  if (!wait) {
    execute();
    return {
      dispatched: true,
      async: true,
      task_id: task.id,
      decision,
      hint: "Consulta el resultado con antigravity_list_tasks (status completed/failed); el digest queda en result.summary.",
    };
  }

  const result = await execute();
  return { dispatched: true, async: false, task_id: task.id, decision, ...result };
}
