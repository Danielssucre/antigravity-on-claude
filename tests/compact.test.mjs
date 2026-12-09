import test from "node:test";
import assert from "node:assert/strict";
import { compactTask, listTasksView } from "../mcp-server/server.mjs";

const big = "x".repeat(5000);
const task = {
  id: "task_1",
  title: "T",
  status: "completed",
  prompt: big,
  metadata: { worker: "antigravity", model: "gemini-4-hydrogen-medium", complexity: "standard" },
  updated_at: "2026-12-09T00:00:00Z",
  result: {
    summary: big,
    verification: JSON.stringify({ usage: { total_tokens: 123 }, duration_seconds: 4.5, output_path: "/tmp/o.md" }),
  },
};
const fakeStore = {
  calls: [],
  listTasks(f) { this.calls.push(f); return [task, task]; },
  getTask(id) { if (id !== "task_1") throw new Error("Task not found"); return task; },
};

test("C1. compactTask recorta el texto y conserva los metadatos utiles", () => {
  const c = compactTask(task);
  assert.equal(c.tokens, 123);
  assert.equal(c.model, "gemini-4-hydrogen-medium");
  assert.equal(c.output_path, "/tmp/o.md");
  assert.ok(c.preview.length <= 241);
  assert.equal(c.prompt, undefined);
  assert.ok(JSON.stringify(c).length < 800);
});

test("C2. listTasksView: compacto por defecto con limite 10; full devuelve todo", () => {
  const out = listTasksView(fakeStore, { status: "completed" });
  assert.equal(out.length, 2);
  assert.equal(out[0].prompt, undefined);
  assert.deepEqual(fakeStore.calls.at(-1), { limit: 10, status: "completed" });
  const full = listTasksView(fakeStore, { detail: "full", limit: 3 });
  assert.equal(full[0].prompt.length, 5000);
  assert.equal(fakeStore.calls.at(-1).limit, 3);
});

test("C3. listTasksView con task_id devuelve una sola tarea; detail invalido falla", () => {
  assert.equal(listTasksView(fakeStore, { task_id: "task_1" }).id, "task_1");
  assert.equal(listTasksView(fakeStore, { task_id: "task_1", detail: "full" }).prompt.length, 5000);
  assert.throws(() => listTasksView(fakeStore, { detail: "huge" }));
});

test("C4. tarea sin resultado ni verificacion no rompe", () => {
  const c = compactTask({ id: "t", title: "p", status: "pending", prompt: "hola" });
  assert.equal(c.tokens, null);
  assert.equal(c.preview, "hola");
});
