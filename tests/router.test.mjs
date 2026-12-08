import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { decide, parseUsage, planAttempts, pressureFor, poolOf, poolStatus } from "../mcp-server/router.mjs";
import { runHermes, validateHermesArgs, wrapPromptHermes } from "../mcp-server/hermes.mjs";
import { BridgeStore } from "../mcp-server/bridge-store.mjs";
import {
  buildAllowList,
  dispatchTask,
  parseAgyJson,
  parseAgyOutput,
  runAgy,
  suggestAllowCommands,
  wrapPrompt,
} from "../mcp-server/dispatch.mjs";

const SAMPLE_USAGE = [
  "Gemini Models\tWeekly Limit Remaining\t23%\t2026-12-13T18:29:59Z",
  "Gemini Models\tFive Hour Limit Remaining\t100%\t2026-12-09T00:51:13Z",
  "Claude and GPT models\tWeekly Limit Remaining\t0%\t2026-12-13T18:42:58Z",
  "Claude and GPT models\tFive Hour Limit Remaining\tdisabled\t",
].join("\n");

function usageWith({ gw = 80, g5 = 100, cw = 80, c5 = null, g5reset = "2026-12-09T00:51:13Z" } = {}) {
  return {
    gemini: {
      weekly: { remaining: gw, resets_at: "2026-12-13T18:29:59Z", disabled: false },
      five_hour: { remaining: g5, resets_at: g5reset, disabled: false },
    },
    claude_gpt: {
      weekly: { remaining: cw, resets_at: "2026-12-13T18:42:58Z", disabled: false },
      five_hour: c5 === null ? { remaining: null, resets_at: null, disabled: true } : { remaining: c5, resets_at: null, disabled: false },
    },
  };
}

test("R1. parseUsage lee la salida real de `agy usage`", () => {
  const u = parseUsage(SAMPLE_USAGE);
  assert.equal(u.gemini.weekly.remaining, 23);
  assert.equal(u.gemini.weekly.resets_at, "2026-12-13T18:29:59Z");
  assert.equal(u.gemini.five_hour.remaining, 100);
  assert.equal(u.claude_gpt.weekly.remaining, 0);
  assert.equal(u.claude_gpt.five_hour.disabled, true);
  assert.equal(u.claude_gpt.five_hour.remaining, null);
  assert.deepEqual(parseUsage("basura sin tabs"), { gemini: {}, claude_gpt: {} });
});

test("R2. pressureFor y poolOf", () => {
  assert.equal(pressureFor(80), "normal");
  assert.equal(pressureFor(39), "tight");
  assert.equal(pressureFor(14), "critical");
  assert.equal(pressureFor(3), "exhausted");
  assert.equal(pressureFor(null), "unknown");
  assert.equal(poolOf("gemini-4-neon-high"), "gemini");
  assert.equal(poolOf("claude-opus-5-5-high"), "claude_gpt");
  assert.equal(poolOf("otra-cosa"), "unknown");
  assert.equal(poolStatus(usageWith({ gw: 23 }), "gemini").pressure, "tight");
});

test("R3. con la cuota real de hoy (Gemini 23%, Claude 0%) se delega a Gemini", () => {
  const usage = parseUsage(SAMPLE_USAGE);
  const bulk = decide({ usage, complexity: "bulk" });
  assert.equal(bulk.action, "delegate");
  assert.equal(bulk.model, "gemini-4-hydrogen-low");
  const std = decide({ usage, complexity: "standard" });
  assert.equal(std.model, "gemini-4-hydrogen-low", "standard baja a esfuerzo bajo con cuota ajustada");
  const hard = decide({ usage, complexity: "hard" });
  assert.equal(hard.model, "gemini-4-neon-high", "hard conserva el modelo fuerte (calidad primero)");
});

test("R4. presion critica: solo se delega trabajo hard", () => {
  const usage = usageWith({ gw: 10, cw: 0 });
  assert.equal(decide({ usage, complexity: "bulk" }).action, "keep_local");
  assert.equal(decide({ usage, complexity: "standard" }).action, "keep_local");
  assert.equal(decide({ usage, complexity: "hard" }).action, "delegate");
  assert.equal(decide({ usage, complexity: "bulk", force: true }).action, "delegate");
});

test("R5. cuota agotada: nada se delega, ni con force", () => {
  const usage = usageWith({ gw: 0, cw: 0 });
  for (const complexity of ["bulk", "standard", "hard"]) {
    assert.equal(decide({ usage, complexity }).action, "keep_local");
    assert.equal(decide({ usage, complexity, force: true }).action, "keep_local");
  }
});

test("R6. ventana de 5 horas agotada: aplaza y dice cuando se renueva", () => {
  const usage = usageWith({ gw: 60, g5: 0, cw: 0, g5reset: "2026-12-09T00:51:13Z" });
  const d = decide({ usage, complexity: "bulk" });
  assert.equal(d.action, "defer");
  assert.equal(d.resets_at, "2026-12-09T00:51:13Z");
});

test("R7. si Gemini esta bloqueado pero el pool Claude/GPT tiene cuota, usa el fallback", () => {
  const usage = usageWith({ gw: 60, g5: 0, cw: 70, c5: 50 });
  const d = decide({ usage, complexity: "hard" });
  assert.equal(d.action, "delegate");
  assert.equal(d.model, "claude-opus-5-5-high");
  assert.equal(d.pool, "claude_gpt");
});

test("R8. cuota ilegible: falla cerrado, force lo permite", () => {
  const usage = { gemini: {}, claude_gpt: {} };
  assert.equal(decide({ usage, complexity: "hard" }).action, "keep_local");
  assert.equal(decide({ usage, complexity: "hard", force: true }).action, "delegate");
});

test("R9. complexity invalida lanza error y model explicito respeta su pool", () => {
  assert.throws(() => decide({ usage: usageWith(), complexity: "nope" }));
  const usage = usageWith({ gw: 80, cw: 0 });
  assert.equal(decide({ usage, complexity: "hard", model: "claude-opus-5-5-high" }).action, "keep_local");
  assert.equal(decide({ usage, complexity: "hard", model: "gemini-4-neon-high" }).model, "gemini-4-neon-high");
});

function makeStore() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ag-dispatch-"));
  const workspaceRoot = path.join(base, "home");
  const project = path.join(workspaceRoot, "proj");
  fs.mkdirSync(project, { recursive: true });
  const store = new BridgeStore({
    bridgeDir: path.join(base, "bridge"),
    brainDir: path.join(base, "brain"),
    workspaceRoot,
  });
  return { base, store, project };
}

const okUsage = async () => ({ ok: true, usage: usageWith({ gw: 80, cw: 80, c5: 50 }), raw: "", error: null });
const fakeRun = (overrides = {}) => async (opts) => ({
  ok: true,
  status: "SUCCESS",
  response: "RESULTADO: hecho en " + opts.model,
  conversation_id: "conv-1",
  duration_seconds: 1.5,
  num_turns: 1,
  usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
  error: null,
  ...overrides,
});

test("D1. dispatch delega, guarda salida completa y devuelve digest", async () => {
  const { base, store, project } = makeStore();
  try {
    const res = await dispatchTask(store, { title: "t", prompt: "haz algo", complexity: "bulk", cwd: project }, { readUsage: okUsage, runAgy: fakeRun() });
    assert.equal(res.dispatched, true);
    assert.equal(res.ok, true);
    assert.match(res.digest, /hecho en gemini-4-hydrogen-low/);
    assert.ok(fs.existsSync(res.output_path));
    const task = store.getTask(res.task_id);
    assert.equal(task.status, "completed");
    assert.equal(task.recipient, "antigravity");
    assert.equal(JSON.parse(task.result.verification).usage.total_tokens, 110);
    const events = fs.readFileSync(store.eventsFile, "utf8");
    assert.match(events, /dispatch_started/);
    assert.match(events, /dispatch_done/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("D2. con cuota agotada no se crea tarea ni se lanza el agente", async () => {
  const { base, store, project } = makeStore();
  try {
    let launched = false;
    const res = await dispatchTask(
      store,
      { title: "t", prompt: "x", cwd: project },
      {
        readUsage: async () => ({ ok: true, usage: usageWith({ gw: 0, cw: 0 }), raw: "", error: null }),
        runAgy: async () => {
          launched = true;
          return fakeRun()();
        },
      }
    );
    assert.equal(res.dispatched, false);
    assert.equal(res.decision.action, "keep_local");
    assert.equal(launched, false);
    assert.equal(store.listTasks({}).length, 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("D3. validaciones: modo auto prohibido, cwd fuera del workspace, modelo invalido", async () => {
  const { base, store, project } = makeStore();
  try {
    const deps = { readUsage: okUsage, runAgy: fakeRun() };
    await assert.rejects(() => dispatchTask(store, { title: "t", prompt: "x", cwd: project, mode: "auto" }, deps), /auto/);
    await assert.rejects(() => dispatchTask(store, { title: "t", prompt: "x", cwd: "/etc" }, deps), /Access denied|escapes/);
    await assert.rejects(() => dispatchTask(store, { title: "t", prompt: "x", cwd: project, model: "x; rm -rf /" }, deps), /invalid model/);
    await assert.rejects(() => dispatchTask(store, { title: "", prompt: "x", cwd: project }, deps), /title/);
    assert.equal(store.listTasks({}).length, 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("D4. digest largo se trunca y apunta al archivo completo", async () => {
  const { base, store, project } = makeStore();
  try {
    const long = "A".repeat(3000);
    const res = await dispatchTask(
      store,
      { title: "t", prompt: "x", cwd: project, max_digest_chars: 500 },
      { readUsage: okUsage, runAgy: fakeRun({ response: long }) }
    );
    assert.ok(res.digest.length < 700);
    assert.match(res.digest, /salida completa en/);
    assert.equal(fs.readFileSync(res.output_path, "utf8").length, 3000);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("D5. fallo del agente marca la tarea como failed", async () => {
  const { base, store, project } = makeStore();
  try {
    const res = await dispatchTask(
      store,
      { title: "t", prompt: "x", cwd: project },
      { readUsage: okUsage, runAgy: fakeRun({ ok: false, status: "ERROR", response: "", error: "boom", usage: null }) }
    );
    assert.equal(res.ok, false);
    assert.equal(store.getTask(res.task_id).status, "failed");
    assert.match(store.getTask(res.task_id).result.summary, /boom/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("D6. wait:false devuelve task_id al instante y la tarea termina en segundo plano", async () => {
  const { base, store, project } = makeStore();
  try {
    const res = await dispatchTask(
      store,
      { title: "t", prompt: "x", cwd: project, wait: false },
      { readUsage: okUsage, runAgy: async (o) => { await new Promise((r) => setTimeout(r, 50)); return fakeRun()(o); } }
    );
    assert.equal(res.async, true);
    assert.equal(store.getTask(res.task_id).status, "in_progress");
    for (let i = 0; i < 40 && store.getTask(res.task_id).status === "in_progress"; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(store.getTask(res.task_id).status, "completed");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// ---------- runAgy con un `agy` falso (cero cuota gastada) ----------

function makeFakeAgy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-agy-"));
  const bin = path.join(dir, "agy");
  fs.writeFileSync(
    bin,
    [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      'if (process.env.FAKE_AGY_ARGS) fs.writeFileSync(process.env.FAKE_AGY_ARGS, JSON.stringify(process.argv.slice(2)));',
      'process.stdout.write(process.env.FAKE_AGY_OUT || "");',
      "",
    ].join("\n"),
    { mode: 0o755 }
  );
  return { dir, bin, argsFile: path.join(dir, "args.json") };
}

async function withFakeAgy(out, fn) {
  const fake = makeFakeAgy();
  const prevOut = process.env.FAKE_AGY_OUT;
  const prevArgs = process.env.FAKE_AGY_ARGS;
  process.env.FAKE_AGY_OUT = out;
  process.env.FAKE_AGY_ARGS = fake.argsFile;
  try {
    return await fn(fake);
  } finally {
    if (prevOut === undefined) delete process.env.FAKE_AGY_OUT;
    else process.env.FAKE_AGY_OUT = prevOut;
    if (prevArgs === undefined) delete process.env.FAKE_AGY_ARGS;
    else process.env.FAKE_AGY_ARGS = prevArgs;
    fs.rmSync(fake.dir, { recursive: true, force: true });
  }
}

test("A1. SUCCESS con respuesta vacia y permisos denegados se reporta como fallo con diagnostico", async () => {
  const out =
    'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for\n' +
    JSON.stringify({
      conversation_id: "c1",
      status: "SUCCESS",
      response: "",
      num_turns: 1,
      usage: { total_tokens: 25270 },
      denied_actions: [{ action: "command", display_name: "Bash" }],
    }) +
    "\n";
  await withFakeAgy(out, async (fake) => {
    const res = await runAgy({ prompt: "p", model: "gemini-4-hydrogen-low", cwd: os.tmpdir(), bin: fake.bin });
    assert.equal(res.ok, false);
    assert.equal(res.status, "EMPTY_RESPONSE");
    assert.match(res.error, /allow_commands/);
    assert.match(res.error, /Bash/);
    assert.equal(res.denied_actions.length, 1);
    assert.equal(res.usage.total_tokens, 25270);
  });
});

test("A2. runAgy exito: pasa --settings con allow-list de solo lectura, --sandbox y nunca --dangerously-skip-permissions", async () => {
  const out = JSON.stringify({ conversation_id: "c2", status: "SUCCESS", response: "OK\n", num_turns: 1, usage: { total_tokens: 10 } });
  await withFakeAgy(out, async (fake) => {
    const res = await runAgy({
      prompt: "hola",
      model: "gemini-4-hydrogen-low",
      cwd: os.tmpdir(),
      allowCommands: ["node"],
      bin: fake.bin,
    });
    assert.equal(res.ok, true);
    assert.equal(res.response, "OK\n");
    const argv = JSON.parse(fs.readFileSync(fake.argsFile, "utf8"));
    assert.ok(argv.includes("--sandbox"));
    assert.equal(argv[argv.indexOf("--mode") + 1], "plan");
    assert.equal(argv[argv.indexOf("--model") + 1], "gemini-4-hydrogen-low");
    assert.equal(argv[argv.indexOf("--output-format") + 1], "stream-json");
    assert.ok(!argv.includes("--dangerously-skip-permissions"));
    const settings = JSON.parse(argv[argv.indexOf("--settings") + 1]);
    assert.deepEqual(settings.permissions.allow, ["command(ls)", "command(wc)", "command(grep)", "command(head)", "command(tail)", "command(node)"]);
  });
});

test("A3. salida no JSON se reporta como ERROR", async () => {
  await withFakeAgy("algo salio mal sin json", async (fake) => {
    const res = await runAgy({ prompt: "p", model: "gemini-4-hydrogen-low", cwd: os.tmpdir(), bin: fake.bin });
    assert.equal(res.ok, false);
    assert.equal(res.status, "ERROR");
    assert.match(res.error, /algo salio mal/);
  });
});

test("A4. buildAllowList valida nombres, bloquea comandos peligrosos y deduplica", () => {
  assert.deepEqual(buildAllowList(), ["ls", "wc", "grep", "head", "tail"]);
  assert.deepEqual(buildAllowList(["ls", "node"]), ["ls", "wc", "grep", "head", "tail", "node"]);
  assert.throws(() => buildAllowList(["rm"]), /not allowed/);
  assert.throws(() => buildAllowList(["SUDO"]), /not allowed/);
  assert.throws(() => buildAllowList(["curl"]), /not allowed/);
  assert.throws(() => buildAllowList(["ls; rm -rf /"]), /invalid command name/);
  assert.throws(() => buildAllowList("ls"), /array/);
});

test("A5. parseAgyJson separa el aviso previo del JSON", () => {
  const { parsed, prefix } = parseAgyJson('aviso uno\naviso dos\n{"status":"SUCCESS","response":"x"}\n');
  assert.equal(parsed.status, "SUCCESS");
  assert.equal(prefix, "aviso uno\naviso dos");
  assert.equal(parseAgyJson("").parsed, null);
  assert.equal(parseAgyJson("no json").parsed, null);
});

test("D7. dispatch rechaza allow_commands peligrosos antes de crear la tarea", async () => {
  const { base, store, project } = makeStore();
  try {
    await assert.rejects(
      () => dispatchTask(store, { title: "t", prompt: "x", cwd: project, allow_commands: ["rm"] }, { readUsage: okUsage, runAgy: fakeRun() }),
      /not allowed/
    );
    assert.equal(store.listTasks({}).length, 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// ---------- stream-json: comandos denegados y sugerencia de allow_commands ----------
// Salida real medida con gemini-4-neon-high: usó `find ... | sort && wc ...` y se denegó.

const STREAM_DENIED = [
  JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "c3",
      step_index: 3,
      state: "ERROR",
      step_type: "tool",
      tool_name: "run_command",
      tool_info: {
        name: "run_command",
        parameters: { CommandLine: 'find mcp-server -name "*.mjs" | sort && wc -l mcp-server/router.mjs' },
        error: { type: "TOOL_ERROR", message: 'permission check failed for command "find mcp-server ..."' },
      },
    },
  }),
  'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for',
  JSON.stringify({
    event: "result",
    result: {
      conversation_id: "c3",
      status: "SUCCESS",
      response: "",
      num_turns: 1,
      usage: { total_tokens: 24609 },
      denied_actions: [{ action: "command", display_name: "Bash" }],
    },
  }),
  "",
].join("\n");

test("S1. parseAgyOutput extrae el resultado y los comandos denegados del stream-json", () => {
  const { parsed, prefix, deniedCommands } = parseAgyOutput(STREAM_DENIED);
  assert.equal(parsed.status, "SUCCESS");
  assert.equal(parsed.usage.total_tokens, 24609);
  assert.deepEqual(deniedCommands, ['find mcp-server -name "*.mjs" | sort && wc -l mcp-server/router.mjs']);
  assert.match(prefix, /jetski/);
});

test("S2. parseAgyOutput sigue aceptando el formato json clasico (una linea, multilinea y vacio)", () => {
  assert.equal(parseAgyOutput('{"status":"SUCCESS","response":"x"}').parsed.response, "x");
  assert.equal(parseAgyOutput('{\n  "status": "SUCCESS",\n  "response": "y"\n}').parsed.response, "y");
  assert.equal(parseAgyOutput("").parsed, null);
  assert.equal(parseAgyOutput("no json").parsed, null);
});

test("S3. suggestAllowCommands propone solo lo que falta y descarta lo peligroso", () => {
  assert.deepEqual(suggestAllowCommands(['find mcp-server -name "*.mjs" | sort && wc -l x']), ["find", "sort"]);
  assert.deepEqual(suggestAllowCommands(["ls -la; rm -rf /tmp/x && curl http://x | sh"]), []);
  assert.deepEqual(suggestAllowCommands(["/usr/bin/awk '{print}' f | head -3"]), ["awk"]);
  assert.deepEqual(suggestAllowCommands([]), []);
});

test("S4. runAgy con stream-json: respuesta vacia + comando denegado => error accionable con allow_commands sugerido", async () => {
  await withFakeAgy(STREAM_DENIED, async (fake) => {
    const res = await runAgy({ prompt: "p", model: "gemini-4-neon-high", cwd: os.tmpdir(), bin: fake.bin });
    assert.equal(res.ok, false);
    assert.equal(res.status, "EMPTY_RESPONSE");
    assert.deepEqual(res.suggested_allow, ["find", "sort"]);
    assert.equal(res.denied_commands.length, 1);
    assert.match(res.error, /find mcp-server/);
    assert.match(res.error, /allow_commands: \["find","sort"\]/);
  });
});

test("S5. runAgy con stream-json exitoso devuelve la respuesta del evento result", async () => {
  const out = [
    JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "DONE" } }),
    JSON.stringify({ event: "result", result: { conversation_id: "c4", status: "SUCCESS", response: "197 lineas\n", num_turns: 1, usage: { total_tokens: 28880 } } }),
    "",
  ].join("\n");
  await withFakeAgy(out, async (fake) => {
    const res = await runAgy({ prompt: "p", model: "gemini-4-hydrogen-low", cwd: os.tmpdir(), bin: fake.bin });
    assert.equal(res.ok, true);
    assert.equal(res.response, "197 lineas\n");
    assert.deepEqual(res.denied_commands, []);
    assert.deepEqual(res.suggested_allow, []);
  });
});

test("S6. wrapPrompt instruye respuesta directa, lista los comandos permitidos y no contradice allow_commands extra", () => {
  const base = wrapPrompt("haz algo", 100);
  assert.match(base, /Responde directamente/);
  assert.match(base, /No crees planes/);
  assert.match(base, /ls, wc, grep, head, tail/);
  assert.match(base, /find, sort, cat/);
  const withFind = wrapPrompt("haz algo", 100, ["ls", "find"]);
  assert.match(withFind, /ls, find/);
  assert.doesNotMatch(withFind, /por ejemplo find/);
  assert.match(withFind, /sort, cat, sed/);
});

// ---------- Politica de trabajador (Hermes gratis / Antigravity) ----------

test("W1. planAttempts: la politica decide quien trabaja", () => {
  assert.deepEqual(planAttempts({ sensitivity: "private", complexity: "bulk" }), ["antigravity"]);
  assert.deepEqual(planAttempts({}), ["antigravity"], "por defecto todo es privado");
  assert.deepEqual(planAttempts({ sensitivity: "public", complexity: "bulk" }), ["antigravity", "hermes"], "Hermes solo como respaldo");
  assert.deepEqual(planAttempts({ sensitivity: "public", complexity: "standard" }), ["antigravity", "hermes"]);
  assert.deepEqual(planAttempts({ sensitivity: "public", complexity: "hard" }), ["antigravity"]);
  assert.deepEqual(planAttempts({ sensitivity: "public", complexity: "bulk", escalate: false }), ["antigravity"]);
  assert.deepEqual(planAttempts({ worker: "antigravity", sensitivity: "public", complexity: "bulk" }), ["antigravity"]);
  assert.deepEqual(planAttempts({ worker: "hermes", sensitivity: "public", complexity: "hard" }), ["hermes", "antigravity"]);
  assert.throws(() => planAttempts({ worker: "hermes", sensitivity: "private" }), /public/);
  assert.throws(() => planAttempts({ worker: "otro" }), /worker/);
  assert.throws(() => planAttempts({ sensitivity: "secreto" }), /sensitivity/);
});

const fakeHermesRun = (overrides = {}) => async (opts) => ({
  ok: true,
  status: "SUCCESS",
  response: "HERMES: hecho con " + opts.model,
  usage: { total_tokens: 900, api_calls: 2, estimated_cost_usd: 0 },
  duration_seconds: 3.2,
  model: opts.model,
  provider: opts.provider,
  changed_files: [],
  error: null,
  ...overrides,
});
const mustNotRun = (who) => async () => {
  throw new Error(`${who} no debia ejecutarse`);
};

test("D8. worker hermes explicito + public: trabaja Hermes, no se toca Antigravity ni se lee su cuota", async () => {
  const { base, store, project } = makeStore();
  try {
    let usageReads = 0;
    const res = await dispatchTask(
      store,
      { title: "t", prompt: "x", cwd: project, complexity: "bulk", sensitivity: "public", worker: "hermes" },
      { readUsage: async () => { usageReads++; return okUsage(); }, runAgy: mustNotRun("agy"), runHermes: fakeHermesRun() }
    );
    assert.equal(res.ok, true);
    assert.equal(res.worker, "hermes");
    assert.equal(res.model, "upstage/solar-mini-4-5:free");
    assert.match(res.digest, /HERMES: hecho/);
    assert.equal(res.trail.length, 1);
    assert.equal(usageReads, 0);
    const task = store.getTask(res.task_id);
    assert.equal(task.status, "completed");
    assert.equal(JSON.parse(task.result.verification).worker, "hermes");
    assert.equal(task.metadata.sensitivity, "public");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("D9. private (por defecto): nunca se llama a Hermes", async () => {
  const { base, store, project } = makeStore();
  try {
    const res = await dispatchTask(
      store,
      { title: "t", prompt: "x", cwd: project, complexity: "bulk" },
      { readUsage: okUsage, runAgy: fakeRun(), runHermes: mustNotRun("hermes") }
    );
    assert.equal(res.ok, true);
    assert.equal(res.worker, "antigravity");
    assert.deepEqual(res.plan, ["antigravity"]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("D10. worker hermes explicito: si falla, escala a Antigravity y deja ambos intentos en el rastro", async () => {
  const { base, store, project } = makeStore();
  try {
    const res = await dispatchTask(
      store,
      { title: "t", prompt: "x", cwd: project, complexity: "standard", sensitivity: "public", worker: "hermes" },
      {
        readUsage: okUsage,
        runAgy: fakeRun(),
        runHermes: fakeHermesRun({ ok: false, status: "FAILED", response: "", usage: null, error: "Model no disponible" }),
      }
    );
    assert.equal(res.ok, true);
    assert.equal(res.worker, "antigravity");
    assert.equal(res.trail.length, 2);
    assert.equal(res.trail[0].worker, "hermes");
    assert.equal(res.trail[0].ok, false);
    assert.match(res.trail[0].error, /Model no disponible/);
    assert.equal(res.trail[1].worker, "antigravity");
    assert.equal(store.getTask(res.task_id).status, "completed");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("D11. Hermes falla y la cuota de Antigravity no permite escalar: falla con el motivo de ambos", async () => {
  const { base, store, project } = makeStore();
  try {
    const res = await dispatchTask(
      store,
      { title: "t", prompt: "x", cwd: project, complexity: "bulk", sensitivity: "public", worker: "hermes" },
      {
        readUsage: async () => ({ ok: true, usage: usageWith({ gw: 0, cw: 0 }), raw: "", error: null }),
        runAgy: mustNotRun("agy"),
        runHermes: fakeHermesRun({ ok: false, status: "TIMEOUT", response: "", usage: null, error: "hermes excedio 10s" }),
      }
    );
    assert.equal(res.dispatched, true);
    assert.equal(res.ok, false);
    assert.equal(store.getTask(res.task_id).status, "failed");
    assert.match(res.digest, /hermes/);
    assert.match(res.digest, /TIMEOUT/);
    assert.match(res.digest, /no se delego \(keep_local\)/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("D12. worker hermes con datos privados se rechaza antes de crear tarea", async () => {
  const { base, store, project } = makeStore();
  try {
    await assert.rejects(
      () => dispatchTask(store, { title: "t", prompt: "x", cwd: project, worker: "hermes" }, { readUsage: okUsage, runAgy: mustNotRun("agy"), runHermes: mustNotRun("hermes") }),
      /public/
    );
    await assert.rejects(
      () => dispatchTask(store, { title: "t", prompt: "x", cwd: project, sensitivity: "secreto" }, { readUsage: okUsage }),
      /sensitivity/
    );
    assert.equal(store.listTasks({}).length, 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("D13. public + hard va directo a Antigravity (el modelo gratis es pequeño)", async () => {
  const { base, store, project } = makeStore();
  try {
    const res = await dispatchTask(
      store,
      { title: "t", prompt: "x", cwd: project, complexity: "hard", sensitivity: "public" },
      { readUsage: okUsage, runAgy: fakeRun(), runHermes: mustNotRun("hermes") }
    );
    assert.equal(res.worker, "antigravity");
    assert.deepEqual(res.plan, ["antigravity"]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("D14. worker hermes explicito con escalate:false: si falla no se gasta cuota de Antigravity", async () => {
  const { base, store, project } = makeStore();
  try {
    const res = await dispatchTask(
      store,
      { title: "t", prompt: "x", cwd: project, complexity: "bulk", sensitivity: "public", worker: "hermes", escalate: false },
      { readUsage: mustNotRun("readUsage"), runAgy: mustNotRun("agy"), runHermes: fakeHermesRun({ ok: false, status: "FAILED", response: "", usage: null, error: "x" }) }
    );
    assert.equal(res.ok, false);
    assert.equal(res.trail.length, 1);
    assert.equal(store.getTask(res.task_id).status, "failed");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("D15. hermes_model / hermes_toolsets invalidos se rechazan", async () => {
  const { base, store, project } = makeStore();
  try {
    const deps = { readUsage: okUsage, runAgy: fakeRun(), runHermes: fakeHermesRun() };
    await assert.rejects(() => dispatchTask(store, { title: "t", prompt: "x", cwd: project, sensitivity: "public", hermes_model: "x; rm -rf /" }, deps), /hermes_model/);
    await assert.rejects(() => dispatchTask(store, { title: "t", prompt: "x", cwd: project, sensitivity: "public", hermes_toolsets: ["file", "a b"] }, deps), /toolset/);
    assert.equal(store.listTasks({}).length, 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// ---------- runHermes con un `hermes` falso (cero llamadas reales) ----------

function makeFakeHermes() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-hermes-"));
  const bin = path.join(dir, "hermes");
  fs.writeFileSync(
    bin,
    [
      "#!/usr/bin/env node",
      'const fs = require("node:fs"); const path = require("node:path");',
      "const a = process.argv.slice(2);",
      'const uf = a[a.indexOf("--usage-file") + 1];',
      "if (process.env.FAKE_HERMES_USAGE) fs.writeFileSync(uf, process.env.FAKE_HERMES_USAGE);",
      'if (process.env.FAKE_HERMES_WRITE) fs.writeFileSync(path.join(process.cwd(), process.env.FAKE_HERMES_WRITE), "x");',
      "if (process.env.FAKE_HERMES_ARGS) fs.writeFileSync(process.env.FAKE_HERMES_ARGS, JSON.stringify(a));",
      'process.stdout.write(process.env.FAKE_HERMES_OUT || "");',
      "",
    ].join("\n"),
    { mode: 0o755 }
  );
  return { dir, bin, argsFile: path.join(dir, "args.json") };
}

async function withFakeHermes(env, fn) {
  const fake = makeFakeHermes();
  const keys = ["FAKE_HERMES_USAGE", "FAKE_HERMES_WRITE", "FAKE_HERMES_OUT", "FAKE_HERMES_ARGS"];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, { FAKE_HERMES_ARGS: fake.argsFile }, env);
  try {
    return await fn(fake);
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    fs.rmSync(fake.dir, { recursive: true, force: true });
  }
}

const USAGE_OK = JSON.stringify({ completed: true, failed: false, input_tokens: 8631, output_tokens: 189, cache_read_tokens: 4096, total_tokens: 8820, api_calls: 2, estimated_cost_usd: 0 });

test("H1. runHermes exito: usa -z, el modelo, el proveedor y el usage-file; devuelve tokens y costo", async () => {
  await withFakeHermes({ FAKE_HERMES_USAGE: USAGE_OK, FAKE_HERMES_OUT: "5 archivos, 197 lineas\n" }, async (fake) => {
    const res = await runHermes({ prompt: "hola", cwd: os.tmpdir(), bin: fake.bin });
    assert.equal(res.ok, true);
    assert.equal(res.status, "SUCCESS");
    assert.equal(res.response, "5 archivos, 197 lineas");
    assert.equal(res.usage.total_tokens, 8820);
    assert.equal(res.usage.estimated_cost_usd, 0);
    const argv = JSON.parse(fs.readFileSync(fake.argsFile, "utf8"));
    assert.equal(argv[0], "-z");
    assert.equal(argv[argv.indexOf("-m") + 1], "upstage/solar-mini-4-5:free");
    assert.equal(argv[argv.indexOf("--provider") + 1], "nous");
    assert.equal(argv[argv.indexOf("--reasoning") + 1], "low");
    assert.equal(argv[argv.indexOf("-t") + 1], "file,terminal");
    assert.ok(argv.includes("--usage-file"));
    assert.ok(!argv.includes("--yolo"));
  });
});

test("H2. error del proveedor impreso en stdout con codigo 0: se detecta como FAILED por el usage-file", async () => {
  const usage = JSON.stringify({ completed: false, failed: false, api_calls: 1 });
  const out = "Model 'stealth/tinsel-alpha' isn't available on Nous Portal.\nProvider said: HTTP 404\n";
  await withFakeHermes({ FAKE_HERMES_USAGE: usage, FAKE_HERMES_OUT: out }, async (fake) => {
    const res = await runHermes({ prompt: "p", cwd: os.tmpdir(), bin: fake.bin });
    assert.equal(res.ok, false);
    assert.equal(res.status, "FAILED");
    assert.match(res.error, /isn't available/);
  });
});

test("H3. sin usage-file ni salida: FAILED con diagnostico; completado pero vacio: EMPTY_RESPONSE", async () => {
  await withFakeHermes({}, async (fake) => {
    const res = await runHermes({ prompt: "p", cwd: os.tmpdir(), bin: fake.bin });
    assert.equal(res.ok, false);
    assert.equal(res.status, "FAILED");
    assert.match(res.error, /codigo/);
  });
  await withFakeHermes({ FAKE_HERMES_USAGE: USAGE_OK, FAKE_HERMES_OUT: "" }, async (fake) => {
    const res = await runHermes({ prompt: "p", cwd: os.tmpdir(), bin: fake.bin });
    assert.equal(res.ok, false);
    assert.equal(res.status, "EMPTY_RESPONSE");
  });
});

test("H4. guarda de solo lectura: archivos nuevos en modo plan => fallo; en accept-edits => se listan", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-repo-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    await withFakeHermes({ FAKE_HERMES_USAGE: USAGE_OK, FAKE_HERMES_OUT: "listo", FAKE_HERMES_WRITE: "nuevo.txt" }, async (fake) => {
      const plan = await runHermes({ prompt: "p", cwd: repo, mode: "plan", bin: fake.bin });
      assert.equal(plan.ok, false);
      assert.equal(plan.status, "MODIFIED_FILES_IN_PLAN_MODE");
      assert.ok(plan.changed_files.some((l) => l.includes("nuevo.txt")));
      assert.match(plan.error, /nuevo\.txt/);
      fs.rmSync(path.join(repo, "nuevo.txt"));

      const edits = await runHermes({ prompt: "p", cwd: repo, mode: "accept-edits", bin: fake.bin });
      assert.equal(edits.ok, true);
      assert.ok(edits.changed_files.some((l) => l.includes("nuevo.txt")));
    });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("H5. archivos que ya estaban sin commit antes de correr no cuentan como cambios del agente", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-repo-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "previo.txt"), "ya estaba");
    await withFakeHermes({ FAKE_HERMES_USAGE: USAGE_OK, FAKE_HERMES_OUT: "listo" }, async (fake) => {
      const res = await runHermes({ prompt: "p", cwd: repo, mode: "plan", bin: fake.bin });
      assert.equal(res.ok, true);
      assert.deepEqual(res.changed_files, []);
    });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("H6. validateHermesArgs y wrapPromptHermes", () => {
  assert.doesNotThrow(() => validateHermesArgs({ model: "upstage/solar-mini-4-5:free", toolsets: ["file", "terminal"] }));
  assert.throws(() => validateHermesArgs({ model: "a b" }), /hermes_model/);
  assert.throws(() => validateHermesArgs({ toolsets: [] }), /non-empty/);
  assert.throws(() => validateHermesArgs({ toolsets: ["ok", "x;y"] }), /toolset/);
  assert.match(wrapPromptHermes("haz algo", 100, "plan"), /SOLO LECTURA/);
  assert.match(wrapPromptHermes("haz algo", 100, "accept-edits"), /editar archivos/);
  assert.match(wrapPromptHermes("haz algo", 100), /Responde directamente/);
});

// ---------- Antigravity por defecto; Hermes solo como respaldo ----------

test("D16. auto + public: trabaja Antigravity y Hermes ni se toca", async () => {
  const { base, store, project } = makeStore();
  try {
    const res = await dispatchTask(
      store,
      { title: "t", prompt: "x", cwd: project, complexity: "bulk", sensitivity: "public" },
      { readUsage: okUsage, runAgy: fakeRun(), runHermes: mustNotRun("hermes") }
    );
    assert.equal(res.ok, true);
    assert.equal(res.worker, "antigravity");
    assert.deepEqual(res.plan, ["antigravity", "hermes"]);
    assert.equal(res.trail.length, 1);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("D17. auto + public con la cuota de Antigravity agotada: respaldo en Hermes en vez de rendirse", async () => {
  const { base, store, project } = makeStore();
  try {
    const res = await dispatchTask(
      store,
      { title: "t", prompt: "x", cwd: project, complexity: "bulk", sensitivity: "public" },
      {
        readUsage: async () => ({ ok: true, usage: usageWith({ gw: 0, cw: 0 }), raw: "", error: null }),
        runAgy: mustNotRun("agy"),
        runHermes: fakeHermesRun(),
      }
    );
    assert.equal(res.dispatched, true);
    assert.equal(res.ok, true);
    assert.equal(res.worker, "hermes");
    assert.equal(res.trail.length, 2);
    assert.equal(res.trail[0].worker, "antigravity");
    assert.equal(res.trail[0].skipped, true);
    assert.equal(res.trail[1].worker, "hermes");
    assert.equal(store.getTask(res.task_id).status, "completed");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("D18. auto + public: si Antigravity falla (no es cuota), Hermes respalda", async () => {
  const { base, store, project } = makeStore();
  try {
    const res = await dispatchTask(
      store,
      { title: "t", prompt: "x", cwd: project, complexity: "standard", sensitivity: "public" },
      {
        readUsage: okUsage,
        runAgy: fakeRun({ ok: false, status: "EMPTY_RESPONSE", response: "", usage: null, error: "sin respuesta" }),
        runHermes: fakeHermesRun(),
      }
    );
    assert.equal(res.ok, true);
    assert.equal(res.worker, "hermes");
    assert.equal(res.trail[0].worker, "antigravity");
    assert.equal(res.trail[0].ok, false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("D19. PRIVACIDAD: con datos private y cuota agotada no se usa Hermes ni se crea tarea", async () => {
  const { base, store, project } = makeStore();
  try {
    const res = await dispatchTask(
      store,
      { title: "t", prompt: "x", cwd: project, complexity: "bulk", sensitivity: "private" },
      {
        readUsage: async () => ({ ok: true, usage: usageWith({ gw: 0, cw: 0 }), raw: "", error: null }),
        runAgy: mustNotRun("agy"),
        runHermes: mustNotRun("hermes"),
      }
    );
    assert.equal(res.dispatched, false);
    assert.equal(res.decision.action, "keep_local");
    assert.deepEqual(res.plan, ["antigravity"]);
    assert.equal(store.listTasks({}).length, 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("D20. public + hard con cuota agotada: sin respaldo gratuito, no se delega", async () => {
  const { base, store, project } = makeStore();
  try {
    const res = await dispatchTask(
      store,
      { title: "t", prompt: "x", cwd: project, complexity: "hard", sensitivity: "public" },
      {
        readUsage: async () => ({ ok: true, usage: usageWith({ gw: 0, cw: 0 }), raw: "", error: null }),
        runAgy: mustNotRun("agy"),
        runHermes: mustNotRun("hermes"),
      }
    );
    assert.equal(res.dispatched, false);
    assert.equal(store.listTasks({}).length, 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
