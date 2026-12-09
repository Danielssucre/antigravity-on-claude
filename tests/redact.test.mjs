import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSecrets } from "../mcp-server/redact.mjs";
import { BridgeStore } from "../mcp-server/bridge-store.mjs";
import { dispatchTask } from "../mcp-server/dispatch.mjs";

function makeSandbox() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ag-redact-test-"));
  const bridgeDir = path.join(base, "bridge");
  const brainDir = path.join(base, "brain");
  const workspaceRoot = path.join(base, "workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.mkdirSync(path.join(brainDir, "conv-red"), { recursive: true });
  const store = new BridgeStore({ bridgeDir, brainDir, workspaceRoot, profile: "power" });
  return { base, bridgeDir, brainDir, workspaceRoot, store };
}

test("RED1. redacta cada patron de secreto requerido", () => {
  const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234567890abcdef\n-----END RSA PRIVATE KEY-----";
  const rPem = redactSecrets(`key:\n${pem}\ndone`, { env: {} });
  assert.equal(rPem.redactions, 1);
  assert.ok(!rPem.text.includes("MIIEowIBAAKCAQEA"));
  assert.match(rPem.text, /\[REDACTED:pem\]/);

  // AWS AKIA/ASIA + secret
  const awsSample =
    "AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE\nTEMP=ASIAIOSFODNN7EXAMPLE\naws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
  const rAws = redactSecrets(awsSample, { env: {} });
  assert.equal(rAws.redactions, 3);
  assert.ok(!rAws.text.includes("AKIAIOSFODNN7EXAMPLE"));
  assert.ok(!rAws.text.includes("ASIAIOSFODNN7EXAMPLE"));
  assert.ok(!rAws.text.includes("wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"));
  assert.match(rAws.text, /\[REDACTED:aws_key\]/);
  assert.match(rAws.text, /\[REDACTED:aws_secret\]/);

  // GitHub tokens: ghp_, gho_, ghs_, github_pat_
  const ghSample = [
    "ghp_1234567890abcdefghij1234567890abcd",
    "gho_1234567890abcdefghij1234567890abcd",
    "ghs_1234567890abcdefghij1234567890abcd",
    "github_pat_11AAAAAA0123456789_abcdefghijklmnop",
  ].join(" ");
  const rGh = redactSecrets(ghSample, { env: {} });
  assert.equal(rGh.redactions, 4);
  assert.ok(!rGh.text.includes("ghp_"));
  assert.ok(!rGh.text.includes("github_pat_"));
  assert.match(rGh.text, /\[REDACTED:github\]/);

  // OpenAI & Anthropic sk-...
  const skSample = "openai=sk-proj-1234567890abcdefghijklmnop ant=sk-ant-api03-1234567890abcdefghij";
  const rSk = redactSecrets(skSample, { env: {} });
  assert.equal(rSk.redactions, 2);
  assert.ok(!rSk.text.includes("sk-proj-"));
  assert.ok(!rSk.text.includes("sk-ant-"));

  // Google AIza...
  const rGoogle = redactSecrets("key=AIzaSyD-1234567890abcdefghijklmnopqrs", { env: {} });
  assert.equal(rGoogle.redactions, 1);
  assert.match(rGoogle.text, /\[REDACTED:google\]/);

  // Slack xox[abpr]-
  const slackSample = "xoxb-1234567890-abcdef xoxp-1234567890-abcdef xoxa-1234567890-abcdef xoxr-1234567890-abcdef";
  const rSlack = redactSecrets(slackSample, { env: {} });
  assert.equal(rSlack.redactions, 4);
  assert.match(rSlack.text, /\[REDACTED:slack\]/);

  // JWT
  const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
  const rJwt = redactSecrets(`jwt=${jwt}`, { env: {} });
  assert.equal(rJwt.redactions, 1);
  assert.match(rJwt.text, /\[REDACTED:jwt\]/);

  // Authorization: Bearer
  const rBearer = redactSecrets("Authorization: Bearer myCustomOpaqueToken999", { env: {} });
  assert.equal(rBearer.redactions, 1);
  assert.equal(rBearer.text, "Authorization: Bearer [REDACTED:bearer]");

  // Asignaciones password/passwd/secret/token/api_key/apikey >= 8 chars
  const assigns = [
    "password=myPassword123",
    "passwd: supersecret99",
    'secret = "topSecretValue"',
    "token: 'tok_value_9876'",
    "api_key=abcdef123456",
    "apikey: 12345678",
  ].join("\n");
  const rAssign = redactSecrets(assigns, { env: {} });
  assert.equal(rAssign.redactions, 6);
  assert.ok(!rAssign.text.includes("myPassword123"));
  assert.ok(!rAssign.text.includes("supersecret99"));
  assert.ok(!rAssign.text.includes("topSecretValue"));
  assert.ok(!rAssign.text.includes("tok_value_9876"));
  assert.ok(!rAssign.text.includes("abcdef123456"));
  assert.ok(!rAssign.text.includes("12345678"));
});

test("RED2. redacta valores literales de BRIDGE_AUTH_TOKEN y envs sensibles >=12 chars sin falsos positivos", () => {
  const customEnv = {
    BRIDGE_AUTH_TOKEN: "bridge_tok_literal_999",
    CUSTOM_SERVICE_SECRET: "literalEnvSecretValue42",
    SHORT_KEY: "too_short",
    NORMAL_VAR: "not_a_secret_env_name_at_all",
  };
  const input = [
    "url=https://example.com/mcp/bridge_tok_literal_999",
    "leaked=literalEnvSecretValue42",
    "short=too_short",
    "normal=not_a_secret_env_name_at_all",
  ].join("\n");
  const r = redactSecrets(input, { env: customEnv });
  assert.equal(r.redactions, 2);
  assert.ok(!r.text.includes("bridge_tok_literal_999"));
  assert.ok(!r.text.includes("literalEnvSecretValue42"));
  assert.ok(r.text.includes("too_short"));
  assert.ok(r.text.includes("not_a_secret_env_name_at_all"));

  // Casos sin falsos positivos: SHA-1 de git (40 hex), SHA-256 (64 hex), codigo normal
  const clean = [
    "commit a94a8fe5ccb19ba61c4c0873d391e987982fbbd3",
    "sha256: e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    "const token = getToken();",
    "const secret = process.env.MY_SECRET;",
    "password = short7",
    "token = <your-token>",
    "https://github.com/Danielssucre/antigravity-on-claude.git",
  ].join("\n");
  const rClean = redactSecrets(clean, { env: {} });
  assert.equal(rClean.redactions, 0);
  assert.equal(rClean.text, clean);
});

test("RED3. integracion en read_file, grep_search, read_artifact, run_command y digest de dispatch", async () => {
  const { base, brainDir, workspaceRoot, store } = makeSandbox();
  const prevAuth = process.env.BRIDGE_AUTH_TOKEN;
  process.env.BRIDGE_AUTH_TOKEN = "bridge_e2e_secret_token_2026";
  try {
    const srcFile = path.join(workspaceRoot, "config.txt");
    fs.writeFileSync(
      srcFile,
      [
        "gh=ghp_1234567890abcdefghij1234567890abcd",
        "sha=a94a8fe5ccb19ba61c4c0873d391e987982fbbd3",
      ].join("\n")
    );

    // read_file
    const rf = store.workspace.readFile({ path: srcFile });
    assert.equal(rf.redactions, 1);
    assert.ok(!rf.content.includes("ghp_1234567890"));
    assert.ok(rf.content.includes("a94a8fe5ccb19ba61c4c0873d391e987982fbbd3"));

    // grep_search
    const gr = store.workspace.grepSearch({ search_path: workspaceRoot, query: "gh=" });
    assert.equal(gr.count, 1);
    assert.equal(gr.redactions, 1);
    assert.ok(!gr.matches[0].content.includes("ghp_1234567890"));

    // read_artifact
    fs.writeFileSync(
      path.join(brainDir, "conv-red", "notes.md"),
      "Header: Authorization: Bearer superSecretBearerToken99\n"
    );
    const ra = store.readArtifact({ artifact_path: "conv-red/notes.md" });
    assert.equal(ra.redactions, 1);
    assert.ok(!ra.content.includes("superSecretBearerToken99"));

    // run_command (stdout + stderr)
    const cmd = await store.workspace.runCommand({
      command:
        "node -e \"console.log('tok=' + process.env.BRIDGE_AUTH_TOKEN); console.error('aws=AKIAIOSFODNN7EXAMPLE');\"",
      cwd: workspaceRoot,
    });
    assert.equal(cmd.ok, true);
    assert.equal(cmd.redactions, 2);
    assert.ok(!cmd.stdout.includes("bridge_e2e_secret_token_2026"));
    assert.ok(!cmd.stderr.includes("AKIAIOSFODNN7EXAMPLE"));

    // run_command limpio no incluye redactions
    const cmdClean = await store.workspace.runCommand({
      command: "node -e \"console.log('a94a8fe5ccb19ba61c4c0873d391e987982fbbd3')\"",
      cwd: workspaceRoot,
    });
    assert.equal(cmdClean.redactions, undefined);

    // dispatch digest
    const disp = await dispatchTask(
      store,
      { title: "Redact digest test", prompt: "Inspect", cwd: workspaceRoot, complexity: "bulk" },
      {
        readUsage: async () => ({
          ok: true,
          error: null,
          usage: {
            gemini: { weekly: { remaining: 80, resets_at: null, disabled: false }, five_hour: { remaining: 90, resets_at: null, disabled: false } },
            claude_gpt: { weekly: { remaining: 50, resets_at: null, disabled: false }, five_hour: { remaining: 90, resets_at: null, disabled: false } },
          },
        }),
        runAgy: async () => ({
          ok: true,
          status: "SUCCESS",
          response: "Encontrado key AIzaSyD-1234567890abcdefghijklmnopqrs en salida",
          usage: { total_tokens: 100 },
          duration_seconds: 1,
        }),
      }
    );
    assert.equal(disp.ok, true);
    assert.equal(disp.redactions, 1);
    assert.ok(!disp.digest.includes("AIzaSyD-"));
    assert.match(disp.digest, /\[REDACTED:google\]/);
  } finally {
    if (prevAuth === undefined) delete process.env.BRIDGE_AUTH_TOKEN;
    else process.env.BRIDGE_AUTH_TOKEN = prevAuth;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("R-cmd. run_command no devuelve secretos en el eco del comando", async () => {
  const { redactSecrets } = await import("../mcp-server/redact.mjs");
  const cmd = "echo ghp_" + "B".repeat(36);
  assert.ok(!redactSecrets(cmd).text.includes("ghp_BBBB"));
});
