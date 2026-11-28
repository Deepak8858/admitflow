/** @typedef {Record<string, string | undefined>} Environment */
/** @typedef {"web" | "worker" | "migration"} RuntimeRole */
/** @typedef {{ variable: string; reason: "missing" | "invalid" }} ConfigurationIssue */

/** Validate key encoding without exposing or retaining decoded material.
 * @param {unknown} value
 */
export function canonicalKey(value) {
  return typeof value === "string" && /^[A-Za-z0-9+/]{43}=$/.test(value)
    && Buffer.from(value, "base64").toString("base64") === value;
}

/** @param {string | undefined} value */
export function validIntakeContactKeys(value) {
  try {
    const keys = JSON.parse(value || "null");
    return Array.isArray(keys) && keys.length >= 1 && keys.length <= 4
      && keys.every(canonicalKey) && new Set(keys).size === keys.length;
  } catch { return false; }
}

/** @param {string | undefined} value @param {boolean} [direct] */
export function validDatabaseUrl(value, direct = false) {
  if (!value || value.trim() !== value) return false;
  try {
    const url = new URL(value);
    return ["postgres:", "postgresql:"].includes(url.protocol) && Boolean(url.hostname)
      && url.pathname.length > 1 && url.pathname !== "/" && !url.hash && !value.includes("#")
      && url.port !== "0" && Boolean(decodeURIComponent(url.pathname.slice(1)).trim())
      && Boolean(decodeURIComponent(url.username) || !url.username)
      && Boolean(decodeURIComponent(url.password) || !url.password)
      && (!direct || !/-pooler(?:\.|$)/i.test(url.hostname));
  } catch { return false; }
}

/** @param {Environment} env @returns {{ url?: string; issues: ConfigurationIssue[] }} */
export function rateLimitRedisConfiguration(env) {
  /** @type {ConfigurationIssue[]} */
  const issues = [];
  if (env.REDIS_HOST && !env.REDIS_URL) {
    if (!env.REDIS_PASSWORD?.trim()) issues.push({ variable: "REDIS_PASSWORD", reason: "missing" });
    if (env.REDIS_TLS !== "true") issues.push({ variable: "REDIS_TLS", reason: "invalid" });
    const port = env.REDIS_PORT || "6379";
    if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) issues.push({ variable: "REDIS_PORT", reason: "invalid" });
    const url = new URL("rediss://redis.invalid");
    try {
      url.hostname = env.REDIS_HOST;
      if (url.hostname !== env.REDIS_HOST.toLowerCase() || env.REDIS_HOST.trim() !== env.REDIS_HOST) throw new Error();
    } catch { issues.push({ variable: "REDIS_HOST", reason: "invalid" }); }
    if (issues.length) return { issues };
    url.port = port; url.password = env.REDIS_PASSWORD;
    return { url: url.toString(), issues };
  }
  if (!env.REDIS_URL?.trim()) return { issues: [{ variable: "REDIS_URL", reason: "missing" }] };
  try {
    const url = new URL(env.REDIS_URL);
    if (!url.password || env.REDIS_URL.trim() !== env.REDIS_URL || url.protocol !== "rediss:"
      || !url.hostname || url.port === "0" || url.search || url.hash || /[?#]/.test(env.REDIS_URL)
      || (url.pathname && url.pathname !== "/" && (!/^\/\d+$/.test(url.pathname) || !Number.isSafeInteger(Number(url.pathname.slice(1)))))) throw new Error();
    decodeURIComponent(url.username); decodeURIComponent(url.password);
    return { url: url.toString(), issues };
  } catch { return { issues: [{ variable: "REDIS_URL", reason: "invalid" }] }; }
}

/** Pure and dependency-free so the same policy can run in the standalone entrypoint.
 * @param {Environment} env @param {RuntimeRole} role @returns {ConfigurationIssue[]}
 */
export function runtimeConfiguration(env, role) {
  /** @type {ConfigurationIssue[]} */
  const issues = [];
  const require = key => { if (!env[key]?.trim()) issues.push({ variable: key, reason: "missing" }); };
  const invalid = key => { if (!issues.some(issue => issue.variable === key)) issues.push({ variable: key, reason: "invalid" }); };
  if (!["web", "worker", "migration"].includes(role)) return [{ variable: "ADMITFLOW_PROCESS_ROLE", reason: "invalid" }];
  const db = role === "migration" ? "DATABASE_URL_UNPOOLED" : "DATABASE_URL";
  require(db);
  if (env[db]?.trim() && !validDatabaseUrl(env[db], role === "migration")) invalid(db);
  if (role === "web") {
    for (const key of ["WORKOS_API_KEY", "WORKOS_CLIENT_ID", "WORKOS_COOKIE_PASSWORD", "APP_BASE_URL", "NEXT_PUBLIC_WORKOS_REDIRECT_URI"]) require(key);
    if (env.WORKOS_COOKIE_PASSWORD?.trim() && env.WORKOS_COOKIE_PASSWORD.length < 32) invalid("WORKOS_COOKIE_PASSWORD");
    let origin;
    try {
      const url = new URL(env.APP_BASE_URL || "");
      if (url.protocol !== "https:" || ![url.origin, `${url.origin}/`].includes(env.APP_BASE_URL)) throw new Error();
      origin = url.origin;
    } catch { if (env.APP_BASE_URL?.trim()) invalid("APP_BASE_URL"); }
    if (env.NEXT_PUBLIC_WORKOS_REDIRECT_URI?.trim()
      && (!origin || env.NEXT_PUBLIC_WORKOS_REDIRECT_URI !== `${origin}/callback`)) invalid("NEXT_PUBLIC_WORKOS_REDIRECT_URI");
  }
  if (role !== "migration") {
    if (env.KMS_KEY_ID) {
      if (!env.KMS_KEY_ID.trim() || env.KMS_KEY_ID.trim() !== env.KMS_KEY_ID) invalid("KMS_KEY_ID");
    } else {
      require("INTEGRATION_ENCRYPTION_KEY");
      if (env.INTEGRATION_ENCRYPTION_KEY?.trim() && !canonicalKey(env.INTEGRATION_ENCRYPTION_KEY)) invalid("INTEGRATION_ENCRYPTION_KEY");
    }
    if (env.DATABASE_POOL_SIZE !== undefined && env.DATABASE_POOL_SIZE !== ""
      && (!/^\d+$/.test(env.DATABASE_POOL_SIZE) || Number(env.DATABASE_POOL_SIZE) < 1 || Number(env.DATABASE_POOL_SIZE) > 100)) invalid("DATABASE_POOL_SIZE");
    require("INTAKE_CONTACT_KEYS");
    if (env.INTAKE_CONTACT_KEYS?.trim() && !validIntakeContactKeys(env.INTAKE_CONTACT_KEYS)) invalid("INTAKE_CONTACT_KEYS");
    issues.push(...rateLimitRedisConfiguration(env).issues);
  }
  return issues;
}

/** Values must never be interpolated into configuration diagnostics.
 * @param {ConfigurationIssue} issue
 */
export function configurationMessage(issue) {
  if (issue.reason === "missing") return `Missing required runtime variable: ${issue.variable}`;
  if (issue.variable === "APP_BASE_URL") return "APP_BASE_URL must be a canonical HTTPS origin.";
  return `${issue.variable} is invalid.`;
}
