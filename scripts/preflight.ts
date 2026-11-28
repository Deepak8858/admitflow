import { config } from "dotenv";
import { parseArgs } from "node:util";
import { runtimeConfiguration, type RuntimeRole } from "../src/lib/runtime-config";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export function preflightResult(env: Record<string, string | undefined>, role: RuntimeRole) {
  const issues = runtimeConfiguration(env, role);
  return { ready: issues.length === 0, role, configurationOnly: true, databaseContacted: false, issues };
}

function main() {
  const { values } = parseArgs({ options: { role: { type: "string", default: "web" }, help: { type: "boolean" } }, strict: true });
  if (values.help) console.log("Usage: tsx scripts/preflight.ts [--role web|worker|migration]\nChecks configuration only; never connects to a database or provider and never prints values.");
  else {
    if (!["web", "worker", "migration"].includes(values.role!)) throw new Error("Invalid role");
    config({ path: ".env.local", quiet: true });
    const result = preflightResult(process.env, values.role as RuntimeRole);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ready) process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { main(); } catch { console.error("Preflight could not run. Use --help to check arguments."); process.exitCode = 1; }
}
