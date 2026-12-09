// Perfiles de permisos MCP controlados por BRIDGE_PROFILE = readonly | standard | power.

export const VALID_PROFILES = Object.freeze(["readonly", "standard", "power"]);

export const READONLY_TOOLS = new Set([
  "antigravity_status",
  "antigravity_list_projects",
  "antigravity_list_dir",
  "antigravity_find_files",
  "antigravity_grep_search",
  "antigravity_read_file",
  "antigravity_list_artifacts",
  "antigravity_read_artifact",
  "antigravity_list_tasks",
  "antigravity_read_context",
  "antigravity_quota",
  "antigravity_snapshots",
]);

export const STANDARD_BLOCKED_TOOLS = new Set(["antigravity_run_command"]);

export function resolveProfile(raw = process.env.BRIDGE_PROFILE) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return "power";
  }
  const normalized = String(raw).trim().toLowerCase();
  if (!VALID_PROFILES.includes(normalized)) {
    throw new Error(`Invalid BRIDGE_PROFILE '${raw}'. Allowed: ${VALID_PROFILES.join(", ")}`);
  }
  return normalized;
}

export function isToolListedInProfile(toolName, profile) {
  if (profile === "power") return true;
  if (profile === "readonly") return READONLY_TOOLS.has(toolName);
  if (profile === "standard") return !STANDARD_BLOCKED_TOOLS.has(toolName);
  return false;
}

export function filterToolsForProfile(tools, profile) {
  return tools.filter((t) => isToolListedInProfile(t.name, profile));
}

export function assertToolCallAllowed(toolName, args = {}, profile = "power") {
  if (!isToolListedInProfile(toolName, profile)) {
    throw new Error(`Tool '${toolName}' is not allowed in BRIDGE_PROFILE='${profile}'`);
  }
  if (profile === "standard" && toolName === "antigravity_dispatch" && args?.mode === "accept-edits") {
    throw new Error("Tool 'antigravity_dispatch' with mode='accept-edits' is not allowed in BRIDGE_PROFILE='standard'");
  }
  if (profile === "readonly" && toolName === "antigravity_snapshots") {
    const action = args?.action || "list";
    if (action !== "list" && action !== "diff") {
      throw new Error(`Action '${action}' on 'antigravity_snapshots' is not allowed in BRIDGE_PROFILE='readonly'`);
    }
  }
}
