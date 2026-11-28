import { readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { withVerificationDirectory, requireAvailablePorts, runVerificationStages, verificationSetupMessage } from "./verification-support.mjs";

/** @param {Record<string, string | undefined>} parent @param {string} template @param {string} directory */
export function verificationEnvironment(parent, template, directory) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const [key, value] of Object.entries(parent)) if (value !== undefined && /^(path|systemroot|windir|comspec|pathext|programfiles|programfiles\(x86\)|programdata|systemdrive)$/i.test(key)) env[key.toUpperCase()] = value;
  // Extract variable NAMES only. Empty values prevent Next/dotenv loading .env.local credentials.
  for (const match of template.matchAll(/^\s*(?:#\s*)?([A-Z][A-Z0-9_]*)=/gm)) env[match[1]] = "";
  Object.assign(env, { DATABASE_URL: "", DATABASE_URL_UNPOOLED: "", ADMITFLOW_DB: ":memory:", ADMITFLOW_BROWSER_DB: join(directory, "browser.sqlite"), NEXT_TELEMETRY_DISABLED: "1", KNOWLEDGE_VECTOR_ENABLED: "false", AWS_EC2_METADATA_DISABLED: "true" });
  env.APP_BASE_URL = "";
  Object.assign(env, {
    HOME: join(directory, "home"), USERPROFILE: join(directory, "home"),
    APPDATA: join(directory, "home", "AppData", "Roaming"), LOCALAPPDATA: join(directory, "home", "AppData", "Local"),
    TMPDIR: join(directory, "tmp"), TEMP: join(directory, "tmp"), TMP: join(directory, "tmp"),
    XDG_CACHE_HOME: join(directory, "cache"), npm_config_cache: join(directory, "cache", "npm"),
  });
  env.INTAKE_CONTACT_KEYS = JSON.stringify([Buffer.alloc(32, 17).toString("base64")]);
  // Browser binaries must be provisioned outside the test run and mounted
  // read-only by its sandbox. Never fall back to the developer's home cache.
  if (parent.PLAYWRIGHT_BROWSERS_PATH) env.PLAYWRIGHT_BROWSERS_PATH = parent.PLAYWRIGHT_BROWSERS_PATH;
  env.ADMITFLOW_BROWSER_ISOLATED = "1";
  return env;
}

export const verificationModes = Object.freeze(["--all", "--payments", "--access", "--subscriptions", "--browser", "--browser-public", "--browser-preview", "--browser-public-failed", "--browser-account", "--typecheck", "--build"]);

/** Pure command mapping: full non-browser acceptance and browser acceptance are separate.
 * @param {string} mode @param {string} [platform]
 * @returns {import("./verification-support.mjs").VerificationStage[]}
 */
export function verificationPlan(mode, platform = process.platform) {
  if (!verificationModes.includes(mode)) throw new Error("Unknown verification mode.");
  const MINUTE = 60_000;
  const node = (name, args, minutes = 10) => ({ name, args, timeoutMs: minutes * MINUTE });
  const tsc = node("project-typecheck", ["node_modules/typescript/bin/tsc", "--noEmit", "--incremental", "false"]);
  const app = args => ["node_modules/tsx/dist/cli.mjs", "--test", ...args];
  const browser = node("browser-general", ["node_modules/@playwright/test/cli.js", "test"], 30);
  const account = node("browser-account", ["node_modules/@playwright/test/cli.js", "test", "--config", "playwright.account.config.ts"], 30);
  const builds = [
    node("infra-typecheck", ["node_modules/typescript/bin/tsc", "-p", "infra/tsconfig.json", "--pretty", "false"]),
    node("next-build", ["node_modules/next/dist/bin/next", "build"], 20),
    node("service-build", ["infra/build.mjs"]),
    ...["worker", "payments", "preflight", "intake-retention"].map(name => node(`syntax-${name}`, ["--check", `dist/${name}.mjs`])),
    ...["intake-retention", "payments", "preflight"].map(name => node(`help-${name}`, [`dist/${name}.mjs`, "--help"])),
    node("migration-dry-run", ["node_modules/tsx/dist/cli.mjs", "scripts/migrate.ts", "--dry-run"]),
  ];
  if (mode === "--payments") return [node("payments-tests", app(["tests/payments.test.ts"])), tsc];
  if (mode === "--access") return [node("access-tests", app(["tests/team-access.test.ts", "tests/connected-services.test.ts"])), tsc];
  if (mode === "--subscriptions") return [node("subscription-tests", app(["tests/subscriptions.test.ts", "tests/subscription-intake.test.ts"])), tsc];
  if (mode === "--typecheck") return [tsc];
  if (mode === "--build") return builds;
  if (mode === "--browser-account") return [account];
  if (mode === "--browser") return [browser, account];
  if (mode === "--browser-public-failed") return [node("browser-last-failed-only", [...browser.args, "--last-failed"], 30)];
  if (["--browser-public", "--browser-preview"].includes(mode)) return [browser];
  return [
    { name: "python-tooling-tests", command: platform === "win32" ? "python" : "python3", args: ["-m", "unittest", "discover", "-s", "tests", "-p", "tooling_audio_test.py"], timeoutMs: MINUTE },
    { name: "redis-test-runtime", command: "redis-server", args: ["--version"], timeoutMs: 5000 },
    node("application-tests", app(["tests/*.test.ts"])),
    node("infra-tests", app(["infra/tests/*.test.ts"])),
    node("iam-tests", ["infra/iam/verify.mjs"]), tsc, ...builds,
  ];
}

/** Import-safe for tests; argument validation precedes temporary directory creation. */
export async function main(argv = process.argv.slice(2)) {
  const mode = argv[0] || "--all";
  if (argv.length > 1 || !verificationModes.includes(mode)) throw new Error("Use one supported verification mode.");
  const stages = verificationPlan(mode);
  const browserMode = ["--browser", "--browser-public", "--browser-preview", "--browser-public-failed", "--browser-account"].includes(mode);
  if (browserMode) await requireAvailablePorts(mode === "--browser" ? [3100, 3101] : mode === "--browser-account" ? [3101] : [3100]);
  const root = resolve(import.meta.dirname, "..");
  return withVerificationDirectory("admitflow-verification-", async directory => {
    const env = verificationEnvironment(process.env, readFileSync(join(root, ".env.example"), "utf8"), directory);
    delete env.NODE_ENV; delete env.HOSTNAME; delete env.PORT;
    if (browserMode) {
      env.APP_BASE_URL = mode === "--browser-account" ? "http://127.0.0.1:3101" : "http://127.0.0.1:3100";
      env.PUBLIC_SEARCH_INDEXABLE = mode === "--browser-preview" ? "false" : "true";
    }
    console.log(`Verification scope: ${mode}; ${browserMode ? "browser fixtures only" : mode === "--all" ? "full non-browser suite; browser acceptance is separate" : "focused stages only"}`);
    // Leave five minutes for the outer 30/40-minute CI jobs to report/clean up.
    return runVerificationStages(stages, { cwd: root, env, timeoutMs: (browserMode ? 35 : 25) * 60_000 });
  });
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().then(code => { process.exitCode = code; }).catch(error => { console.error(verificationSetupMessage(error)); process.exitCode = 1; });
}
