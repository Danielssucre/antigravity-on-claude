// Redaccion de secretos en salidas de herramientas (0 dependencias externas).

const PEM_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
const AWS_KEY_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const AWS_SECRET_RE =
  /(\baws[_-]?secret(?:[_-]?access)?(?:[_-]?key)?["']?\s*[:=]\s*["']?)([A-Za-z0-9/+=]{16,80})(["']?)/gi;
const GITHUB_RE = /\b(?:(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9_]{16,255}|github_pat_[A-Za-z0-9_]{16,255})\b/g;
const ANTHROPIC_RE = /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{16,255}\b/g;
const OPENAI_RE = /(?<![A-Za-z0-9_-])sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,255}\b/g;
const GOOGLE_RE = /\bAIza[0-9A-Za-z_-]{30,50}\b/g;
const SLACK_RE = /\bxox[abpr]-[0-9A-Za-z-]{10,255}\b/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{8,}\b/g;
const BEARER_RE = /(\bauthorization["']?\s*[:=]\s*["']?bearer\s+)([^\s"',;}\]]+)/gi;
const GENERIC_ASSIGN_RE =
  /((?:["']?[A-Za-z0-9_-]*_)?["']?(?:password|passwd|secret_key|secret|token|api_key|apikey)["']?\s*[:=]\s*)(?:(["'])([^\s"'`\r\n]{8,})\2|([^\s"'`,;}\])\r\n]{8,}))/gi;

const SENSITIVE_ENV_NAME_RE = /(TOKEN|SECRET|KEY|PASSWORD)/i;

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isPlaceholderOrRedacted(val) {
  if (!val) return true;
  if (val.startsWith("[REDACTED:")) return true;
  if (val.startsWith("$")) return true;
  if (val.startsWith("<") && val.endsWith(">")) return true;
  if (val.includes("(") || val.includes(")")) return true;
  if (/^(?:process\.env\.|os\.environ|undefined|null|true|false)$/i.test(val)) return true;
  if (/^process\.env\.[A-Za-z0-9_]+$/.test(val)) return true;
  return false;
}

function collectEnvSecrets(env) {
  if (!env || typeof env !== "object") return [];
  const found = new Set();

  if (typeof env.BRIDGE_AUTH_TOKEN === "string" && env.BRIDGE_AUTH_TOKEN.length >= 4) {
    if (!env.BRIDGE_AUTH_TOKEN.startsWith("[REDACTED:")) {
      found.add(env.BRIDGE_AUTH_TOKEN);
    }
  }

  for (const [key, val] of Object.entries(env)) {
    if (typeof val !== "string" || val.length < 12) continue;
    if (!SENSITIVE_ENV_NAME_RE.test(key)) continue;
    if (val.startsWith("[REDACTED:")) continue;
    found.add(val);
  }

  // Ordenar de mas largo a mas corto para evitar reemplazos parciales
  return [...found].sort((a, b) => b.length - a.length);
}

/**
 * Redacta secretos conocidos y valores sensibles de entorno en una cadena de texto.
 * Devuelve { text, redactions }.
 */
export function redactSecrets(input, { env = process.env } = {}) {
  if (typeof input !== "string" || input.length === 0) {
    return { text: input == null ? "" : String(input), redactions: 0 };
  }

  let text = input;
  let redactions = 0;

  const replaceSimple = (regex, label) => {
    text = text.replace(regex, () => {
      redactions += 1;
      return `[REDACTED:${label}]`;
    });
  };

  replaceSimple(PEM_RE, "pem");
  replaceSimple(AWS_KEY_RE, "aws_key");

  text = text.replace(AWS_SECRET_RE, (full, prefix, val, suffix) => {
    if (isPlaceholderOrRedacted(val)) return full;
    redactions += 1;
    return `${prefix}[REDACTED:aws_secret]${suffix}`;
  });

  replaceSimple(GITHUB_RE, "github");
  replaceSimple(ANTHROPIC_RE, "anthropic");
  replaceSimple(OPENAI_RE, "openai");
  replaceSimple(GOOGLE_RE, "google");
  replaceSimple(SLACK_RE, "slack");
  replaceSimple(JWT_RE, "jwt");

  text = text.replace(BEARER_RE, (full, prefix, val) => {
    if (isPlaceholderOrRedacted(val)) return full;
    redactions += 1;
    return `${prefix}[REDACTED:bearer]`;
  });

  text = text.replace(GENERIC_ASSIGN_RE, (full, prefix, quote, quotedVal, bareVal) => {
    const val = quote ? quotedVal : bareVal;
    if (isPlaceholderOrRedacted(val)) return full;
    redactions += 1;
    return quote ? `${prefix}${quote}[REDACTED:secret]${quote}` : `${prefix}[REDACTED:secret]`;
  });

  const envSecrets = collectEnvSecrets(env);
  for (const secret of envSecrets) {
    if (!text.includes(secret)) continue;
    const re = new RegExp(escapeRegex(secret), "g");
    text = text.replace(re, () => {
      redactions += 1;
      return "[REDACTED:env]";
    });
  }

  return { text, redactions };
}
