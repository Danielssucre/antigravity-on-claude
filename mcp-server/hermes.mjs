// Trabajador Hermes (modo `hermes -z`, una sola ejecucion, sin interfaz).
// Medido en este equipo: modelo gratis upstage/solar-mini-4-5:free via Nous Portal.
// OJO: `hermes -z` aprueba automaticamente todo (incluidos comandos de terminal), asi que:
//  - solo se usa con datos NO sensibles (el router lo exige: sensitivity "public");
//  - en modo "plan" se compara `git status` antes/despues y se marca fallo si cambio algun archivo.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runProcess } from "./proc.mjs";

export const DEFAULT_HERMES_MODEL = "upstage/solar-mini-4-5:free";
export const DEFAULT_HERMES_PROVIDER = "nous";
export const DEFAULT_HERMES_TOOLSETS = ["file", "terminal"];
const SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{1,100}$/;
const TOOLSET_RE = /^[a-zA-Z0-9_-]{1,30}$/;

export function resolveHermesBin(env = process.env) {
  if (env.HERMES_BIN) return env.HERMES_BIN;
  const known = [path.join(os.homedir(), ".local", "bin", "hermes"), "/opt/homebrew/bin/hermes", "/usr/local/bin/hermes"];
  for (const c of known) {
    if (fs.existsSync(c)) return c;
  }
  for (const dir of String(env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, "hermes");
    if (fs.existsSync(candidate)) return candidate;
  }
  return "hermes";
}

export function hermesConfigFromEnv(env = process.env) {
  const model = env.HERMES_FREE_MODEL || DEFAULT_HERMES_MODEL;
  const provider = env.HERMES_PROVIDER || DEFAULT_HERMES_PROVIDER;
  if (!SLUG_RE.test(model)) throw new Error("HERMES_FREE_MODEL invalido");
  if (!SLUG_RE.test(provider)) throw new Error("HERMES_PROVIDER invalido");
  return { model, provider };
}

export function validateHermesArgs({ model, toolsets } = {}) {
  if (model !== undefined && !SLUG_RE.test(String(model))) throw new Error("invalid hermes_model");
  if (toolsets !== undefined) {
    if (!Array.isArray(toolsets) || toolsets.length === 0) throw new Error("hermes_toolsets must be a non-empty array");
    for (const t of toolsets) {
      if (!TOOLSET_RE.test(String(t))) throw new Error(`invalid toolset name: ${t}`);
    }
  }
}

export function wrapPromptHermes(prompt, maxWords, mode = "plan") {
  return [
    prompt.trim(),
    "",
    "---",
    "REGLAS DE EJECUCION (obligatorias):",
    "- Responde directamente en tu respuesta final. No esperes aprobacion ni hagas preguntas.",
    mode === "plan"
      ? "- SOLO LECTURA: no crees, modifiques ni borres archivos, y no ejecutes comandos que escriban en disco."
      : "- Puedes editar archivos unicamente dentro del proyecto indicado; no toques nada fuera de el.",
    "",
    `FORMATO DE RESPUESTA (obligatorio, maximo ${maxWords} palabras):`,
    "1) RESULTADO: lo que lograste, en 1-3 lineas.",
    "2) ARCHIVOS: rutas modificadas o relevantes.",
    "3) VERIFICACION: comando o evidencia que comprueba el resultado.",
    "4) DUDAS: lo que no pudiste resolver.",
    "No pegues codigo extenso ni archivos completos: indica rutas.",
  ].join("\n");
}

// Foto del estado de git (lineas de `git status --porcelain`). isRepo=false si cwd no es un repo.
export async function gitSnapshot(cwd) {
  const res = await runProcess("git", ["status", "--porcelain"], { cwd, timeoutMs: 10_000 });
  if (res.code !== 0) return { isRepo: false, lines: new Set() };
  return { isRepo: true, lines: new Set(res.out.split("\n").filter((l) => l.trim() !== "")) };
}

function normalizeUsage(u) {
  if (!u || typeof u !== "object") return null;
  return {
    input_tokens: u.input_tokens ?? null,
    output_tokens: u.output_tokens ?? null,
    cache_read_tokens: u.cache_read_tokens ?? null,
    total_tokens: u.total_tokens ?? null,
    api_calls: u.api_calls ?? null,
    estimated_cost_usd: u.estimated_cost_usd ?? null,
  };
}

/**
 * Ejecuta Hermes en modo one-shot. Nunca lanza.
 * Exito = el --usage-file dice completed:true (Hermes imprime los errores del proveedor en stdout
 * con codigo de salida 0, asi que NO se puede confiar en el codigo de salida ni en que haya texto).
 */
export async function runHermes({
  prompt,
  model = DEFAULT_HERMES_MODEL,
  provider = DEFAULT_HERMES_PROVIDER,
  cwd,
  mode = "plan",
  timeoutS = 180,
  toolsets = DEFAULT_HERMES_TOOLSETS,
  reasoning = "low",
  bin = resolveHermesBin(),
}) {
  validateHermesArgs({ model, toolsets });
  const usageFile = path.join(os.tmpdir(), `hermes-usage-${crypto.randomBytes(6).toString("hex")}.json`);
  const args = ["-z", prompt, "-m", model, "--provider", provider, "--reasoning", reasoning, "-t", toolsets.join(","), "--usage-file", usageFile];

  const before = await gitSnapshot(cwd);
  const started = Date.now();
  const res = await runProcess(bin, args, { cwd, timeoutMs: timeoutS * 1000 });
  const seconds = Math.round(((Date.now() - started) / 1000) * 10) / 10;

  let usage = null;
  try {
    usage = JSON.parse(fs.readFileSync(usageFile, "utf8"));
  } catch {
    usage = null;
  } finally {
    try {
      fs.unlinkSync(usageFile);
    } catch {
      // puede no existir si Hermes fallo antes de escribirlo
    }
  }

  const after = await gitSnapshot(cwd);
  const changed = before.isRepo && after.isRepo ? [...after.lines].filter((l) => !before.lines.has(l)) : [];

  const response = res.out.trim();
  const completed = Boolean(usage && usage.completed === true && !usage.failed);
  const base = { response, usage: normalizeUsage(usage), duration_seconds: seconds, model, provider, changed_files: changed };

  if (res.timedOut) return { ...base, ok: false, status: "TIMEOUT", error: `hermes excedio ${timeoutS}s` };
  if (!completed) {
    const detail = (response || res.err.trim() || `hermes salio con codigo ${res.code}`).slice(0, 2000);
    return { ...base, ok: false, status: "FAILED", error: detail };
  }
  if (response === "") return { ...base, ok: false, status: "EMPTY_RESPONSE", error: "Hermes termino sin respuesta." };
  if (mode === "plan" && changed.length > 0) {
    return {
      ...base,
      ok: false,
      status: "MODIFIED_FILES_IN_PLAN_MODE",
      error: `El agente modifico archivos en modo plan (solo lectura): ${changed.join("; ").slice(0, 600)}. Revisa con git status; no se revirtio nada automaticamente.`,
    };
  }
  return { ...base, ok: true, status: "SUCCESS", error: null };
}
