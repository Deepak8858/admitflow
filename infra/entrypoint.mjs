import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runtimeConfiguration, rateLimitRedisConfiguration, configurationMessage } from "../src/lib/runtime-validation.mjs";

export function prepareEnvironment(environment) {
  const env = { ...environment };
  const issues = runtimeConfiguration(env, env.ADMITFLOW_PROCESS_ROLE);
  if (issues.length) throw new Error(configurationMessage(issues[0]));
  if (["web", "worker"].includes(env.ADMITFLOW_PROCESS_ROLE) && env.REDIS_HOST && !env.REDIS_URL) {
    env.REDIS_URL = rateLimitRedisConfiguration(env).url;
    delete env.REDIS_PASSWORD;
  }
  return env;
}

function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command) throw new Error("A container command is required.");
  const child = spawn(command, args, { env: prepareEnvironment(process.env), stdio: "inherit" });
  // Preserve the worker's SIGTERM drain instead of leaving it behind a shell process.
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => child.kill(signal));
  child.once("error", () => { console.error("Container command could not start."); process.exitCode = 1; });
  child.once("exit", (code, signal) => { process.exitCode = code ?? (signal === "SIGTERM" ? 143 : 1); });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { main(); } catch (error) { console.error(error instanceof Error ? error.message : "Container configuration failed."); process.exitCode = 1; }
}
