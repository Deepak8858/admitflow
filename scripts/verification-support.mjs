import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createServer } from "node:net";

/** @typedef {{ name: string; args: string[]; timeoutMs: number; command?: string }} VerificationStage */
/** @typedef {{ status: number | null; signal?: string | null; error?: boolean; timedOut?: boolean; interrupted?: boolean; cleanupFailed?: boolean; durationMs?: number }} StageResult */

export class VerificationSetupError extends Error {}

/** @param {unknown} error */
export function verificationSetupMessage(error) {
  return error instanceof VerificationSetupError ? error.message : "Verification could not start. Check mode, fixture ports and installed dependencies.";
}

/** A signal, launch error, or missing status must never become a successful run.
 * @param {StageResult} result
 */
export function verificationExitCode(result) {
  if (result.error || result.signal || result.timedOut || result.interrupted || result.cleanupFailed) return 1;
  return typeof result.status === "number" && Number.isInteger(result.status) && result.status >= 0 && result.status <= 255 ? result.status : 1;
}

/** @param {string} prefix @param {(directory: string) => Promise<number>} run */
export async function withVerificationDirectory(prefix, run) {
  if (!/^[a-z][a-z0-9-]+-$/.test(prefix)) throw new Error("Invalid verification directory prefix.");
  const root = resolve(tmpdir());
  const directory = mkdtempSync(join(root, prefix));
  try {
    for (const path of ["home", "home/AppData/Roaming", "home/AppData/Local", "tmp", "cache/npm"]) mkdirSync(join(directory, path), { recursive: true });
    return await run(directory);
  }
  finally {
    if (dirname(resolve(directory)) !== root) throw new Error("Unsafe verification directory.");
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Probe only; never reuse, stop, or claim ownership of an existing listener.
 * @param {number[]} ports
 */
export async function requireAvailablePorts(ports) {
  for (const port of ports) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid verification port.");
    await new Promise((accept, reject) => {
      const socket = createServer();
      socket.once("error", () => reject(new VerificationSetupError(`Verification port ${port} is unavailable; its owner was not stopped.`)));
      socket.listen({ port, host: "127.0.0.1", exclusive: true }, () => {
        socket.close(error => error ? reject(new Error("Verification port probe failed.")) : accept(undefined));
      });
    });
  }
}

/** Run only inside the OS-enforced sandbox; env sanitization is not isolation.
 * @param {VerificationStage} stage
 * @param {{ cwd: string; env: Record<string, string>; signal: AbortSignal }} options
 * @returns {Promise<StageResult>}
 */
export function spawnVerificationStage(stage, options) {
  return new Promise(resolveResult => {
    const started = Date.now();
    if (options.signal.aborted) { resolveResult({ status: null, interrupted: true, durationMs: 0 }); return; }
    let child;
    let timer, forceTimer;
    let timedOut = false, interrupted = false, error = false, cleanupFailed = false;
    let closed = false, stopping = false;
    let cleanup = Promise.resolve();
    // POSIX descendants inherit our dedicated group. On Windows taskkill /T
    // is restricted to the still-running child PID owned by this invocation.
    const killGroup = signal => {
      if (!child?.pid) return;
      try { process.kill(-child.pid, signal); }
      catch (failure) { if (failure?.code !== "ESRCH") cleanupFailed = true; }
    };
    const stop = () => {
      if (closed || stopping || !child?.pid) return;
      stopping = true;
      if (process.platform === "win32") {
        cleanup = new Promise(done => {
          const stopRoot = () => {
            if (!closed && child.exitCode === null && child.signalCode === null) child.kill();
          };
          const systemRoot = options.env.SYSTEMROOT || options.env.SystemRoot;
          const killer = spawn(systemRoot ? join(systemRoot, "System32", "taskkill.exe") : "taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            env: options.env, stdio: "ignore", windowsHide: true, timeout: 5000,
          });
          killer.once("error", () => { cleanupFailed = true; stopRoot(); done(); });
          killer.once("close", code => { if (code !== 0) { cleanupFailed = true; stopRoot(); } done(); });
        });
      } else {
        killGroup("SIGTERM");
        forceTimer = setTimeout(() => killGroup("SIGKILL"), 2000);
      }
    };
    const abort = () => { interrupted = true; stop(); };
    try {
      child = spawn(stage.command || process.execPath, stage.args, {
        cwd: options.cwd, env: options.env, stdio: "inherit", windowsHide: true,
        detached: process.platform !== "win32",
      });
    } catch {
      resolveResult({ status: null, error: true, durationMs: Date.now() - started }); return;
    }
    child.once("error", () => { error = true; });
    child.once("exit", () => {
      // Clean up any orphaned descendants before a subsequent stage starts.
      if (process.platform !== "win32") killGroup("SIGKILL");
    });
    child.once("close", async (status, signal) => {
      closed = true;
      clearTimeout(timer); clearTimeout(forceTimer);
      options.signal.removeEventListener("abort", abort);
      await cleanup;
      resolveResult({ status, signal, error, timedOut, interrupted, cleanupFailed, durationMs: Date.now() - started });
    });
    options.signal.addEventListener("abort", abort, { once: true });
    timer = setTimeout(() => { timedOut = true; stop(); }, stage.timeoutMs);
    if (options.signal.aborted) abort();
  });
}

/**
 * @param {VerificationStage[]} stages
 * @param {{ cwd: string; env: Record<string, string>; timeoutMs: number; signal?: AbortSignal;
 * runStage?: typeof spawnVerificationStage; report?: (stage: VerificationStage, result: StageResult) => void }} options
 */
export async function runVerificationStages(stages, options) {
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) return 1;
  const controller = new AbortController();
  const abort = () => controller.abort();
  const onSignal = () => controller.abort();
  const timer = setTimeout(abort, options.timeoutMs);
  options.signal?.addEventListener("abort", abort, { once: true });
  process.once("SIGINT", onSignal); process.once("SIGTERM", onSignal);
  try {
    if (options.signal?.aborted) controller.abort();
    for (const stage of stages) {
      if (controller.signal.aborted) return 1;
      if (!Number.isFinite(stage.timeoutMs) || stage.timeoutMs <= 0) return 1;
      let result;
      try {
        result = await (options.runStage || spawnVerificationStage)(stage, { ...options, signal: controller.signal });
      } catch { result = { status: null, error: true }; }
      (options.report || ((current, outcome) => console.log("Verification:", JSON.stringify({
        stage: current.name, status: outcome.status, signal: outcome.signal || null,
        failed: verificationExitCode(outcome) !== 0, timedOut: Boolean(outcome.timedOut),
        interrupted: Boolean(outcome.interrupted), cleanupFailed: Boolean(outcome.cleanupFailed), durationMs: outcome.durationMs,
      }))))(stage, result);
      const code = verificationExitCode(result);
      if (code !== 0) return code;
      if (controller.signal.aborted) return 1;
    }
    return controller.signal.aborted ? 1 : 0;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
    process.removeListener("SIGINT", onSignal); process.removeListener("SIGTERM", onSignal);
  }
}
