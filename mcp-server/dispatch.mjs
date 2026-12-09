// Despacho de tareas a agentes de Antigravity (CLI `agy`) con control de cuota.
// Flujo: leer cuota -> decidir (router) -> crear tarea en el bus -> lanzar agy -p
//        -> guardar salida completa en disco -> devolver solo un digest corto.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { COMPLEXITIES, SENSITIVITIES, decide, parseUsage, planAttempts, routesFromEnv } from "./router.mjs";
import { DEFAULT_HERMES_TOOLSETS, hermesConfigFromEnv, runHermes, validateHermesArgs, wrapPromptHermes } from "./hermes.mjs";
import { runProcess } from "./proc.mjs";
import { redactSecrets } from "./redact.mjs";

// "auto" queda fuera a proposito: dispatch nunca da permisos totales al agente.
const ALLOWED_MODES = new Set(["plan", "accept-edits"]);
const MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,80}$/;
const MAX_PROMPT_CHARS = 100_000;
const DEFAULT_TIMEOUT_S = 240;
const MAX_TIMEOUT_S = 900;
const DEFAULT_DIGEST_CHARS = 4000;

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
  // Quien trabajaria segun la politica (sin mirar cuota): orden de intentos por sensibilidad y complejidad.
  const workerPolicy = {};
  for (const s of SENSITIVITIES) {
    workerPolicy[s] = {};
    for (const c of COMPLEXITIES) workerPolicy[s][c] = planAttempts({ sensitivity: s, complexity: c });
  }
  return {
    ok: u.ok,
    error: u.error,
    usage: u.usage,
    decision_preview: preview,
    worker_policy: workerPolicy,
    read_at: new Date().toISOString(),
  };
}

// Mensaje que se antepone al formato de respuesta. Evita dos fallos medidos en pruebas reales:
//  - modelos que usan comandos fuera de la allow-list (p. ej. `find ... | sort`) y quedan sin respuesta;
//  - modelos que en vez de responder escriben un plan y esperan aprobacion.
export function wrapPrompt(prompt, maxWords, allow = DEFAULT_ALLOW_COMMANDS) {
  const examples = ["find", "sort", "cat", "sed", "awk"].filter((c) => !allow.includes(c)).slice(0, 3);
  return [
    prompt.trim(),
    "",
    "---",
    "REGLAS DE EJECUCION (obligatorias):",
    "- Responde directamente en tu respuesta final. No crees planes, artefactos ni archivos para reportar, y no esperes aprobacion.",
    `- En el shell SOLO puedes usar estos comandos: ${allow.join(", ")}. No uses ni encadenes ningun otro comando${examples.length ? ` (por ejemplo ${examples.join(", ")})` : ""}: la ejecucion es no interactiva y todo lo no permitido se deniega y te deja sin respuesta. Para listar archivos usa ls y para leerlos usa tu herramienta de lectura de archivos.`,
    "",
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

// Parsea la salida de agy en cualquiera de sus formatos:
//  - json:        un unico objeto {status, response, usage, denied_actions, ...}
//  - stream-json: NDJSON de eventos. El ultimo es {event:"result", result:{...}} y los
//                 step_update de herramientas denegadas traen la linea de comando completa.
// Devuelve { parsed, prefix, deniedCommands }.
export function parseAgyOutput(stdout) {
  const text = String(stdout || "").trim();
  if (!text) return { parsed: null, prefix: "", deniedCommands: [] };

  const deniedCommands = [];
  const nonJson = [];
  let result = null;
  for (const line of text.split("\n")) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      nonJson.push(line);
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    if (obj.event === "result" && obj.result && typeof obj.result === "object") {
      result = obj.result;
    } else if (obj.event === "step_update") {
      const info = obj.step_update && obj.step_update.tool_info;
      const message = info && info.error && info.error.message;
      const commandLine = info && info.parameters && info.parameters.CommandLine;
      if (typeof message === "string" && /permission check failed/i.test(message) && typeof commandLine === "string") {
        if (!deniedCommands.includes(commandLine)) deniedCommands.push(commandLine);
      }
    } else if (!obj.event && typeof obj.status === "string") {
      result = obj; // formato json clasico en una sola linea
    }
  }
  if (result) return { parsed: result, prefix: nonJson.join("\n").trim(), deniedCommands };

  // json multilinea u otra salida: reutiliza el parser clasico.
  return { ...parseAgyJson(text), deniedCommands };
}

/**
 * A partir de las lineas de comando denegadas, calcula que NOMBRES habria que permitir
 * (excluye los ya permitidos y los peligrosos) para sugerirlos en allow_commands.
 */
export function suggestAllowCommands(deniedCommands, allowed = DEFAULT_ALLOW_COMMANDS) {
  const names = new Set();
  for (const line of deniedCommands || []) {
    for (const segment of String(line).split(/\|\||&&|\||;|\n/)) {
      const first = segment.trim().split(/\s+/)[0] || "";
      const name = first.split("/").pop();
      if (!COMMAND_NAME_RE.test(name)) continue;
      if (allowed.includes(name) || BLOCKED_ALLOW_COMMANDS.has(name.toLowerCase())) continue;
      names.add(name);
    }
  }
  return [...names];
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
  const args = ["-p", prompt, "--model", model, "--mode", mode, "--output-format", "stream-json", "--settings", settings];
  if (sandbox) args.push("--sandbox");
  for (const d of addDirs) args.push("--add-dir", d);

  const res = await runProcess(bin, args, { cwd, timeoutMs: timeoutS * 1000 });
  const { parsed, prefix, deniedCommands } = parseAgyOutput(res.out);

  if (!parsed) {
    return {
      ok: false,
      status: res.timedOut ? "TIMEOUT" : "ERROR",
      response: "",
      error: res.timedOut ? `agy excedio ${timeoutS}s` : (res.err.trim() || res.out.trim() || `agy salio con codigo ${res.code}`).slice(0, 2000),
      usage: null,
      denied_actions: [],
      denied_commands: [],
      suggested_allow: [],
    };
  }

  const response = typeof parsed.response === "string" ? parsed.response : "";
  const denied = Array.isArray(parsed.denied_actions) ? parsed.denied_actions : [];
  const success = parsed.status === "SUCCESS";
  // Un "SUCCESS" con respuesta vacia es un fallo silencioso (gasto cuota sin resultado): se reporta como tal.
  const empty = success && response.trim() === "";

  const uniqueCmds = [...new Set(deniedCommands || [])];
  const suggested = suggestAllowCommands(uniqueCmds, allow);

  let error = null;
  if (!success) {
    error = String(parsed.error || parsed.status || "fallo desconocido").slice(0, 2000);
  } else if (empty) {
    const names = denied.map((d) => d.display_name || d.action).filter(Boolean);
    if (names.length > 0 || uniqueCmds.length > 0) {
      const detail = uniqueCmds.length > 0 ? ` Comandos denegados: ${uniqueCmds.map((c) => "`" + c.slice(0, 160) + "`").join("; ")}.` : "";
      const hint =
        suggested.length > 0
          ? ` Reintenta con allow_commands: ${JSON.stringify(suggested)} si son seguros.`
          : " Reintenta con allow_commands con los comandos necesarios.";
      error = `El agente termino sin respuesta porque se denegaron permisos (${names.join(", ") || "command"}).${detail}${hint} ${prefix}`.trim().slice(0, 2000);
    } else {
      error = `El agente termino sin respuesta. ${prefix}`.trim().slice(0, 2000);
    }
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
    denied_commands: uniqueCmds,
    suggested_allow: suggested,
    error,
  };
}

function makeDigest(text, maxChars, outputPath) {
  const clean = String(text || "").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}\n\n[digest truncado a ${maxChars} caracteres; salida completa en ${outputPath}]`;
}

function trailEntry(worker, model, res) {
  return {
    worker,
    model,
    ok: Boolean(res.ok),
    status: res.status,
    tokens: res.usage ? res.usage.total_tokens ?? null : null,
    seconds: res.duration_seconds ?? null,
    error: res.ok ? null : String(res.error || "").slice(0, 300),
  };
}

/**
 * Orquesta una delegacion completa. `deps` permite inyectar readUsage/runAgy/runHermes en tests.
 *
 * Quien trabaja lo decide planAttempts() (router.mjs) segun `worker`, `sensitivity` y `complexity`:
 *  - por defecto => Antigravity; sensitivity "private" => SOLO Antigravity (nada sale a modelos gratis);
 *  - sensitivity "public" (y no "hard") => Hermes gratis como respaldo si Antigravity no puede (cuota) o falla;
 *  - worker "hermes" (explicito, solo "public") => Hermes primero y Antigravity de respaldo.
 * El intento en Antigravity siempre pasa por el control de cuota (decide()).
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
    worker = "auto",
    sensitivity = "private",
    escalate = true,
    hermes_model,
    hermes_toolsets,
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
  validateHermesArgs({ model: hermes_model, toolsets: hermes_toolsets });
  // Lanza si worker/sensitivity no son validos o si se pide Hermes con datos privados.
  const attempts = planAttempts({ worker, sensitivity, complexity, escalate: escalate !== false });

  // Todas las rutas pasan por el mismo firewall que el resto de herramientas.
  const cwdReal = store.workspace.resolveSafePath(cwd);
  if (!fs.statSync(cwdReal).isDirectory()) throw new Error("cwd must be a directory");
  const addDirsReal = add_dirs.map((d) => store.workspace.resolveSafePath(String(d)));

  const timeoutS = Math.max(10, Math.min(Number(timeout_s) || DEFAULT_TIMEOUT_S, MAX_TIMEOUT_S));
  const digestChars = Math.max(500, Math.min(Number(max_digest_chars) || DEFAULT_DIGEST_CHARS, 20_000));
  const words = Math.round(digestChars / 6);

  const readUsageFn = deps.readUsage || readUsage;
  const runAgyFn = deps.runAgy || runAgy;
  const runHermesFn = deps.runHermes || runHermes;

  let usageCache = null;
  const decideAgy = async () => {
    if (!usageCache) usageCache = await readUsageFn();
    return {
      u: usageCache,
      decision: decide({ usage: usageCache.usage, complexity, force, routes: routesFromEnv(), model }),
    };
  };

  // Si el primer intento es Antigravity y la cuota no permite delegar, no se crea tarea: se informa al instante.
  // Si el plan tiene respaldo (Hermes, datos publicos), el bucle registra que Antigravity no se delego y sigue con Hermes.
  let firstDecision = null;
  if (attempts[0] === "antigravity") {
    const { u, decision } = await decideAgy();
    if (decision.action === "delegate") {
      firstDecision = decision;
    } else if (!attempts.includes("hermes")) {
      store.appendEvent("dispatch_skipped", { title: title.slice(0, 200), complexity, action: decision.action, reason: decision.reason });
      return { dispatched: false, decision, plan: attempts, usage_ok: u.ok, usage_error: u.error };
    }
  }

  const hermesCfg = hermesConfigFromEnv();
  const hModel = hermes_model || hermesCfg.model;
  const hToolsets = hermes_toolsets || DEFAULT_HERMES_TOOLSETS;
  const firstLabel = attempts[0] === "hermes" || !firstDecision ? hModel : firstDecision.model;

  const task = store.sendTask({
    title,
    prompt,
    sender: "claude",
    recipient: "antigravity",
    priority: complexity === "hard" ? "high" : "normal",
    workspace: cwdReal,
    metadata: { via: "dispatch", complexity, worker: attempts[0], model: firstLabel, mode, sensitivity, plan: attempts },
  });
  store.completeTask({ task_id: task.id, status: "in_progress", summary: "", completed_by: "claude" });
  store.appendEvent("dispatch_started", { id: task.id, worker: attempts[0], model: firstLabel, complexity, mode, sensitivity, plan: attempts });

  const execute = async () => {
    const trail = [];
    let winner = null;
    let lastAgy = null;
    let lastHermes = null;
    try {
      for (const w of attempts) {
        if (w === "hermes") {
          const res = await runHermesFn({
            prompt: wrapPromptHermes(prompt, words, mode),
            model: hModel,
            provider: hermesCfg.provider,
            cwd: cwdReal,
            mode,
            timeoutS,
            toolsets: hToolsets,
          });
          lastHermes = res;
          trail.push(trailEntry("hermes", hModel, res));
          if (res.ok) {
            winner = { worker: "hermes", model: hModel, res };
            break;
          }
          continue;
        }

        let decision = trail.length === 0 ? firstDecision : null;
        if (!decision) {
          ({ decision } = await decideAgy());
          if (decision.action !== "delegate") {
            trail.push({ worker: "antigravity", skipped: true, action: decision.action, reason: decision.reason });
            continue;
          }
        }
        const res = await runAgyFn({
          prompt: wrapPrompt(prompt, words, buildAllowList(allow_commands)),
          model: decision.model,
          cwd: cwdReal,
          mode,
          timeoutS,
          addDirs: addDirsReal,
          allowCommands: allow_commands,
        });
        lastAgy = res;
        trail.push(trailEntry("antigravity", decision.model, res));
        if (res.ok) {
          winner = { worker: "antigravity", model: decision.model, res };
          break;
        }
      }

      const ok = Boolean(winner);
      const shown = winner ? winner.res : lastAgy || lastHermes;

      const outDir = path.join(store.bridgeDir, "outputs");
      fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
      const outputPath = path.join(outDir, `${task.id}.md`);
      const failureText = trail
        .map((t, i) => {
          const who = `${i + 1}. ${t.worker}${t.model ? ` (${t.model})` : ""}`;
          return t.skipped ? `${who}: no se delego (${t.action}): ${t.reason}` : `${who}: ${t.status}${t.error ? ` - ${t.error}` : ""}`;
        })
        .join("\n");
      fs.writeFileSync(outputPath, ok ? winner.res.response : failureText, { encoding: "utf8", mode: 0o600 });

      const rawDigest = ok ? makeDigest(winner.res.response, digestChars, outputPath) : `FALLO tras ${trail.length} intento(s):\n${failureText}`;
      const redDigest = redactSecrets(rawDigest);
      const digest = redDigest.text;

      store.completeTask({
        task_id: task.id,
        status: ok ? "completed" : "failed",
        summary: digest,
        verification: JSON.stringify({
          worker: winner ? winner.worker : null,
          model: winner ? winner.model : null,
          trail,
          conversation_id: lastAgy ? lastAgy.conversation_id || null : null,
          duration_seconds: shown ? shown.duration_seconds ?? null : null,
          num_turns: lastAgy ? lastAgy.num_turns ?? null : null,
          usage: shown ? shown.usage || null : null,
          denied_actions: lastAgy ? lastAgy.denied_actions || [] : [],
          denied_commands: lastAgy ? lastAgy.denied_commands || [] : [],
          changed_files: lastHermes ? lastHermes.changed_files || [] : [],
          output_path: outputPath,
        }),
        completed_by: "antigravity",
      });
      store.appendEvent("dispatch_done", {
        id: task.id,
        ok,
        worker: winner ? winner.worker : null,
        model: winner ? winner.model : null,
        attempts: trail.map((t) => t.worker),
        total_tokens: shown && shown.usage ? shown.usage.total_tokens ?? null : null,
      });
      return {
        ok,
        status: shown ? shown.status : "ERROR",
        worker: winner ? winner.worker : null,
        model: winner ? winner.model : null,
        digest,
        ...(redDigest.redactions > 0 ? { redactions: redDigest.redactions } : {}),
        usage: shown ? shown.usage || null : null,
        trail,
        denied_actions: lastAgy ? lastAgy.denied_actions || [] : [],
        denied_commands: lastAgy ? lastAgy.denied_commands || [] : [],
        suggested_allow: lastAgy ? lastAgy.suggested_allow || [] : [],
        changed_files: lastHermes ? lastHermes.changed_files || [] : [],
        output_path: outputPath,
        conversation_id: lastAgy ? lastAgy.conversation_id || null : null,
      };
    } catch (err) {
      store.completeTask({ task_id: task.id, status: "failed", summary: `FALLO interno: ${err.message}`, completed_by: "antigravity" });
      store.appendEvent("dispatch_done", { id: task.id, ok: false, model: firstLabel, error: err.message });
      return { ok: false, status: "ERROR", digest: `FALLO interno: ${err.message}`, usage: null, trail, output_path: null };
    }
  };

  if (!wait) {
    execute();
    return {
      dispatched: true,
      async: true,
      task_id: task.id,
      decision: firstDecision,
      plan: attempts,
      hint: "Consulta el resultado con antigravity_list_tasks (status completed/failed); el digest queda en result.summary.",
    };
  }

  const result = await execute();
  return { dispatched: true, async: false, task_id: task.id, decision: firstDecision, plan: attempts, ...result };
}
