#!/usr/bin/env node
import { BridgeStore } from "../mcp-server/bridge-store.mjs";

const store = new BridgeStore();
const [cmd, ...rest] = process.argv.slice(2);

function getFlag(name, fallback = "") {
  const idx = rest.indexOf(`--${name}`);
  if (idx === -1 || idx + 1 >= rest.length) return fallback;
  return rest[idx + 1];
}

function printJson(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
}

try {
  switch (cmd) {
    case "status":
      printJson(store.getStatus());
      break;

    case "inbox": {
      const recipient = getFlag("recipient", "antigravity");
      const status = getFlag("status", "pending");
      printJson(store.listTasks({ recipient, status }));
      break;
    }

    case "send": {
      const title = getFlag("title");
      const prompt = getFlag("prompt");
      const sender = getFlag("sender", "antigravity");
      const recipient = getFlag("recipient", "claude");
      const priority = getFlag("priority", "normal");
      const workspace = getFlag("workspace", process.cwd());
      printJson(store.sendTask({ title, prompt, sender, recipient, priority, workspace }));
      break;
    }

    case "complete": {
      const task_id = getFlag("id");
      const summary = getFlag("summary");
      const status = getFlag("status", "completed");
      const verification = getFlag("verification", "");
      const completed_by = getFlag("by", "antigravity");
      printJson(store.completeTask({ task_id, summary, status, verification, completed_by }));
      break;
    }

    case "share": {
      const key = getFlag("key");
      const content = getFlag("content");
      const author = getFlag("author", "antigravity");
      printJson(store.shareContext({ key, content, author }));
      break;
    }

    case "context": {
      const key = getFlag("key", "");
      printJson(store.readContext(key || undefined));
      break;
    }

    case "artifacts": {
      const limit = Number(getFlag("limit", "10"));
      printJson(store.listArtifacts({ limit }));
      break;
    }

    default:
      process.stdout.write(
        [
          "Antigravity <-> Claude Bridge CLI",
          "",
          "Usage:",
          "  node scripts/antigravity-cli.mjs status",
          "  node scripts/antigravity-cli.mjs inbox [--recipient antigravity|claude] [--status pending]",
          "  node scripts/antigravity-cli.mjs send --title <t> --prompt <p> [--sender antigravity] [--recipient claude]",
          "  node scripts/antigravity-cli.mjs complete --id <task_id> --summary <s> [--verification <v>]",
          "  node scripts/antigravity-cli.mjs share --key <k> --content <c> [--author antigravity]",
          "  node scripts/antigravity-cli.mjs context [--key <k>]",
          "  node scripts/antigravity-cli.mjs artifacts [--limit 10]",
        ].join("\n") + "\n"
      );
      process.exit(cmd ? 1 : 0);
  }
} catch (err) {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exit(1);
}
