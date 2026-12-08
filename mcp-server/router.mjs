// Router de "simbiosis": decide si una tarea se delega a Antigravity (y con que modelo)
// o si conviene hacerla localmente / aplazarla, segun la cuota real de `agy usage`.
// Modulo PURO (sin I/O): facil de testear y sin gastar cuota.

export const COMPLEXITIES = ["bulk", "standard", "hard"];

// Candidatos ordenados por preferencia. El pool se infiere del id del modelo.
// OJO: el orden de potencia entre las familias Neon/Carbon/Hydrogen no esta
// documentado; estos valores son un punto de partida y se pueden sobreescribir
// con la variable AG_ROUTES_JSON o el parametro `model` de cada llamada.
export const DEFAULT_ROUTES = {
  bulk: ["gemini-4-hydrogen-low", "claude-sonnet-5-5-low"],
  standard: ["gemini-4-hydrogen-medium", "claude-sonnet-5-5-medium"],
  hard: ["gemini-4-neon-high", "claude-opus-5-5-high"],
};

// Umbrales sobre el % de cuota SEMANAL restante.
export const DEFAULT_THRESHOLDS = {
  tight: 40, // por debajo: tareas "standard" bajan a modelos de la ruta "bulk"
  critical: 15, // por debajo: solo se delega trabajo "hard" (calidad primero)
  exhausted: 3, // por debajo (o igual): no se delega nada
};

export function poolOf(modelId) {
  const id = String(modelId || "").toLowerCase();
  if (id.startsWith("gemini")) return "gemini";
  if (id.startsWith("claude") || id.startsWith("gpt")) return "claude_gpt";
  return "unknown";
}

function poolKeyFromLabel(label) {
  const l = label.toLowerCase();
  if (l.startsWith("gemini")) return "gemini";
  if (l.includes("claude") || l.includes("gpt")) return "claude_gpt";
  return null;
}

function windowKeyFromLabel(label) {
  const l = label.toLowerCase();
  if (l.includes("weekly")) return "weekly";
  if (l.includes("five hour") || l.includes("5 hour") || l.includes("five-hour")) return "five_hour";
  return null;
}

/**
 * Parsea la salida de `agy usage`, p. ej.:
 *   Gemini Models\tWeekly Limit Remaining\t23%\t2026-12-13T18:29:59Z
 *   Claude and GPT models\tFive Hour Limit Remaining\tdisabled\t
 * Devuelve { gemini: { weekly, five_hour }, claude_gpt: { weekly, five_hour } }
 * donde cada ventana es { remaining: number|null, resets_at: string|null, disabled: boolean }.
 */
export function parseUsage(text) {
  const usage = { gemini: {}, claude_gpt: {} };
  for (const rawLine of String(text || "").split("\n")) {
    const parts = rawLine.split("\t").map((s) => s.trim());
    if (parts.length < 3) continue;
    const pool = poolKeyFromLabel(parts[0]);
    const win = windowKeyFromLabel(parts[1]);
    if (!pool || !win) continue;
    const value = parts[2];
    const m = /^(\d+(?:\.\d+)?)\s*%$/.exec(value);
    usage[pool][win] = {
      remaining: m ? Number(m[1]) : null,
      resets_at: parts[3] ? parts[3] : null,
      disabled: /^disabled$/i.test(value),
    };
  }
  return usage;
}

export function pressureFor(remainingPct, th = DEFAULT_THRESHOLDS) {
  if (remainingPct === null || remainingPct === undefined || Number.isNaN(remainingPct)) return "unknown";
  if (remainingPct <= th.exhausted) return "exhausted";
  if (remainingPct < th.critical) return "critical";
  if (remainingPct < th.tight) return "tight";
  return "normal";
}

/** Estado de un pool: presion semanal y si la ventana de 5 horas lo bloquea ahora. */
export function poolStatus(usage, pool, thresholds = DEFAULT_THRESHOLDS) {
  const p = (usage && usage[pool]) || {};
  const weekly = p.weekly || null;
  const five = p.five_hour || null;
  const weeklyRemaining = weekly ? weekly.remaining : null;
  const fiveBlocked = Boolean(five && !five.disabled && five.remaining !== null && five.remaining <= thresholds.exhausted);
  return {
    pool,
    weekly_remaining: weeklyRemaining,
    weekly_resets_at: weekly ? weekly.resets_at : null,
    five_hour_remaining: five && !five.disabled ? five.remaining : null,
    five_hour_resets_at: five ? five.resets_at : null,
    pressure: pressureFor(weeklyRemaining, thresholds),
    five_hour_blocked: fiveBlocked,
  };
}

function resolveRoutes(routes) {
  const merged = { ...DEFAULT_ROUTES };
  if (routes && typeof routes === "object") {
    for (const k of COMPLEXITIES) {
      if (Array.isArray(routes[k]) && routes[k].length > 0) merged[k] = routes[k].map(String);
    }
  }
  return merged;
}

/**
 * Decide que hacer con una tarea.
 * @returns {{action:'delegate'|'keep_local'|'defer', model?:string, pool?:string, pressure?:string,
 *            reason:string, resets_at?:string, notes:string[], status?:object}}
 */
export function decide({ usage, complexity = "standard", force = false, thresholds, routes, model } = {}) {
  if (!COMPLEXITIES.includes(complexity)) {
    throw new Error(`complexity must be one of: ${COMPLEXITIES.join(", ")}`);
  }
  const th = { ...DEFAULT_THRESHOLDS, ...(thresholds || {}) };
  const table = resolveRoutes(routes);
  const notes = [
    "Cada llamada a agy tiene ~25K tokens de overhead (prompt de sistema del agente; llamadas consecutivas lo reutilizan parcialmente por cache): agrupa tareas pequeñas en una sola.",
  ];

  // Modelo explicito del llamador: solo se valida cuota de su pool.
  let candidates = model ? [model] : table[complexity];

  // Calidad vs. ahorro: con presion "tight" en el pool preferido, "standard" baja a la ruta "bulk".
  if (!model && complexity === "standard") {
    const first = poolStatus(usage, poolOf(candidates[0]), th);
    if (first.pressure === "tight") {
      candidates = table.bulk;
      notes.push("Cuota semanal ajustada: una tarea 'standard' usa un modelo de esfuerzo bajo para estirar la cuota.");
    }
  }

  const blockedWindows = [];
  const skipped = [];
  for (const cand of candidates) {
    const pool = poolOf(cand);
    if (pool === "unknown") {
      skipped.push(`${cand}: pool desconocido`);
      continue;
    }
    const st = poolStatus(usage, pool, th);

    if (st.pressure === "unknown" && !force) {
      skipped.push(`${cand}: no se pudo leer la cuota de ${pool}`);
      continue;
    }
    if (st.five_hour_blocked) {
      blockedWindows.push(st.five_hour_resets_at);
      skipped.push(`${cand}: ventana de 5 horas agotada`);
      continue;
    }
    if (st.pressure === "exhausted") {
      skipped.push(`${cand}: cuota semanal agotada`);
      continue;
    }
    if (!force && st.pressure === "critical" && complexity !== "hard") {
      skipped.push(`${cand}: cuota semanal critica (${st.weekly_remaining}%), solo se delega trabajo 'hard'`);
      continue;
    }
    return {
      action: "delegate",
      model: cand,
      pool,
      pressure: st.pressure,
      reason: `Cuota ${pool}: semanal ${st.weekly_remaining ?? "?"}% (${st.pressure})`,
      notes,
      status: st,
    };
  }

  const resets = blockedWindows.filter(Boolean).sort()[0];
  if (resets) {
    return {
      action: "defer",
      reason: `Ventana de 5 horas agotada. Se renueva ${resets}. ${skipped.join("; ")}`,
      resets_at: resets,
      notes,
    };
  }
  return {
    action: "keep_local",
    reason: `No se delega: ${skipped.join("; ") || "sin candidatos"}. Resuelve con un comando local o directamente en Claude.`,
    notes,
  };
}

/** Parsea AG_ROUTES_JSON (si existe) sin lanzar excepciones. */
export function routesFromEnv(env = process.env) {
  if (!env.AG_ROUTES_JSON) return undefined;
  try {
    const parsed = JSON.parse(env.AG_ROUTES_JSON);
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

// ---------- Politica de trabajador: quien hace la tarea y en que orden ----------

export const WORKERS = ["auto", "hermes", "antigravity"];
export const SENSITIVITIES = ["private", "public"];

/**
 * Orden de intentos ("hermes" = modelo gratis de un tercero via Hermes; "antigravity" = Gemini via agy).
 * Politica (la decide Claude a partir de la peticion del usuario):
 *  - private (por defecto): NUNCA sale a modelos gratuitos de terceros -> solo Antigravity.
 *  - auto: Antigravity es SIEMPRE el trabajador por defecto.
 *  - public + bulk/standard + escalate: Hermes gratis como RESPALDO, solo si Antigravity no puede
 *    (cuota) o falla. En "hard" no hay respaldo gratuito (el modelo disponible es pequeño).
 *  - worker "hermes" es una eleccion explicita (otro arnes/modelo): Hermes primero y, con escalate,
 *    Antigravity de respaldo; exige sensitivity "public".
 * La cuota NO se mira aqui: el intento "antigravity" pasa luego por decide().
 */
export function planAttempts({ worker = "auto", sensitivity = "private", complexity = "standard", escalate = true } = {}) {
  if (!WORKERS.includes(worker)) throw new Error(`worker must be one of: ${WORKERS.join(", ")}`);
  if (!SENSITIVITIES.includes(sensitivity)) throw new Error(`sensitivity must be one of: ${SENSITIVITIES.join(", ")}`);
  if (!COMPLEXITIES.includes(complexity)) throw new Error(`complexity must be one of: ${COMPLEXITIES.join(", ")}`);

  if (worker === "hermes") {
    if (sensitivity !== "public") {
      throw new Error("Hermes usa modelos gratuitos de terceros: requiere sensitivity 'public' (datos no sensibles)");
    }
    return escalate ? ["hermes", "antigravity"] : ["hermes"];
  }
  if (worker === "antigravity") return ["antigravity"];

  // auto: Antigravity primero; Hermes solo como respaldo con datos publicos y tareas no "hard".
  if (sensitivity === "public" && complexity !== "hard" && escalate) return ["antigravity", "hermes"];
  return ["antigravity"];
}
