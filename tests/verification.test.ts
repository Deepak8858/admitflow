import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { config } from "dotenv";
import { verificationEnvironment, verificationModes, verificationPlan, main as verify } from "../scripts/verify.mjs";
import {
  verificationExitCode, withVerificationDirectory, requireAvailablePorts, runVerificationStages, spawnVerificationStage,
  type StageResult, type VerificationStage,
} from "../scripts/verification-support.mjs";

const stage: VerificationStage = { name: "synthetic", args: ["-e", "process.exit(0)"], timeoutMs: 10_000 };

test("verification classification requires explicit zero without error, signal or cancellation", () => {
  assert.equal(verificationExitCode({ status: 0 }), 0);
  assert.equal(verificationExitCode({ status: 7 }), 7);
  const failures: StageResult[] = [
    { status: null }, { status: -1 }, { status: NaN }, { status: 256 },
    { status: 0, error: true }, { status: null, error: true },
    { status: 0, signal: "SIGTERM" }, { status: null, signal: "SIGKILL" },
    { status: 0, timedOut: true }, { status: 0, interrupted: true }, { status: 0, cleanupFailed: true },
  ];
  for (const result of failures) assert.notEqual(verificationExitCode(result), 0);
});

test("the safe environment defeats inherited values and scratch dotenv fallback without mutating inputs", async () => {
  await withVerificationDirectory("admitflow-contract-", async directory => {
    const parent = {
      PATH: process.env.PATH, HOME: "not-the-test-home", APP_BASE_URL: "https://canary.invalid",
      OPENAI_API_KEY: "canary-provider", AWS_ACCESS_KEY_ID: "canary-cloud", NODE_OPTIONS: "--require=canary",
    };
    const before = { ...parent };
    const template = "APP_BASE_URL=\nOPENAI_API_KEY=\n# WORKOS_API_KEY=\nDATABASE_URL=\n";
    const env = verificationEnvironment(parent, template, directory);
    assert.deepEqual(parent, before);
    assert.equal(env.APP_BASE_URL, "");
    assert.equal(env.OPENAI_API_KEY, "");
    assert.equal(env.WORKOS_API_KEY, "");
    assert.equal(env.DATABASE_URL, "");
    assert.equal(env.AWS_ACCESS_KEY_ID, undefined);
    assert.equal(env.NODE_OPTIONS, undefined);
    assert.equal(env.ADMITFLOW_DB, ":memory:");
    assert.equal(env.HOME, join(directory, "home"));
    assert.equal(env.USERPROFILE, env.HOME);
    assert.equal(env.TMPDIR, join(directory, "tmp"));
    assert.equal(env.XDG_CACHE_HOME, join(directory, "cache"));
    const file = join(directory, ".env.local");
    writeFileSync(file, "APP_BASE_URL=https://dotenv-canary.invalid\nOPENAI_API_KEY=dotenv-canary\n");
    config({ path: file, processEnv: env, quiet: true });
    assert.equal(env.APP_BASE_URL, "");
    assert.equal(env.OPENAI_API_KEY, "");
    assert.equal(verificationEnvironment({}, template, directory).APP_BASE_URL, "");
    env.APP_BASE_URL = "http://127.0.0.1:3101";
    config({ path: file, processEnv: env, quiet: true });
    assert.equal(env.APP_BASE_URL, "http://127.0.0.1:3101");
    return 0;
  });
});

test("full verification contains every non-browser acceptance stage and focused modes remain explicit", () => {
  assert.deepEqual(verificationPlan("--all").map(item => item.name), [
    "python-tooling-tests", "redis-test-runtime", "application-tests", "infra-tests", "iam-tests", "project-typecheck",
    "infra-typecheck", "next-build", "service-build",
    "syntax-worker", "syntax-payments", "syntax-preflight", "syntax-intake-retention",
    "help-intake-retention", "help-payments", "help-preflight", "migration-dry-run",
  ]);
  assert.equal(verificationPlan("--all", "win32")[0].command, "python");
  assert.equal(verificationPlan("--all", "linux")[0].command, "python3");
  assert.ok(verificationPlan("--all").find(item => item.name === "application-tests")?.args.includes("tests/*.test.ts"));
  assert.ok(verificationPlan("--all").find(item => item.name === "infra-tests")?.args.includes("infra/tests/*.test.ts"));
  assert.deepEqual(verificationPlan("--browser").map(item => item.name), ["browser-general", "browser-account"]);
  assert.ok(verificationPlan("--browser-account")[0].args.includes("playwright.account.config.ts"));
  assert.ok(verificationPlan("--browser-public-failed")[0].args.includes("--last-failed"));
  for (const mode of verificationModes) {
    const plan = verificationPlan(mode);
    assert.ok(plan.length > 0);
    assert.ok(plan.every(item => Number.isFinite(item.timeoutMs) && item.timeoutMs > 0));
  }
  const pkg = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
  assert.equal(pkg.scripts.verify, "node scripts/verify.mjs --all");
  assert.equal(pkg.scripts["verify:browser"], "node scripts/verify.mjs --browser");
});

test("the general runner entry point rejects invalid invocation without starting verification", async () => {
  await assert.rejects(verify(["--unknown"]));
  await assert.rejects(verify(["--all", "unexpected"]));
});

test("a failed, cancelled or thrown stage prevents all subsequent stages", async () => {
  let successfulCalls = 0;
  assert.equal(await runVerificationStages([stage, stage], {
    cwd: process.cwd(), env: {}, timeoutMs: 1000,
    runStage: async () => { successfulCalls++; return { status: 0 }; }, report: () => {},
  }), 0);
  assert.equal(successfulCalls, 2);
  for (const result of [{ status: 7 }, { status: null, signal: "SIGTERM" }, { status: 0, timedOut: true }] satisfies StageResult[]) {
    let calls = 0, reports = 0;
    const code = await runVerificationStages([stage, stage], {
      cwd: process.cwd(), env: {}, timeoutMs: 1000,
      runStage: async () => { calls++; return result; },
      report: () => { reports++; },
    });
    assert.notEqual(code, 0);
    assert.equal(calls, 1); assert.equal(reports, 1);
  }
  const signal = new AbortController(); signal.abort();
  assert.equal(await runVerificationStages([stage], {
    cwd: process.cwd(), env: {}, timeoutMs: 1000, signal: signal.signal,
    runStage: async () => { assert.fail("An aborted run must not launch a stage"); },
  }), 1);
  let thrownCalls = 0;
  assert.equal(await runVerificationStages([stage, stage], {
    cwd: process.cwd(), env: {}, timeoutMs: 1000,
    runStage: async () => { thrownCalls++; throw new Error("synthetic launch failure"); }, report: () => {},
  }), 1);
  assert.equal(thrownCalls, 1);
  for (const timeoutMs of [0, -1, NaN, Infinity]) {
    assert.equal(await runVerificationStages([stage], {
      cwd: process.cwd(), env: {}, timeoutMs,
      runStage: async () => { assert.fail("Invalid budgets must fail before launching a stage"); },
    }), 1);
  }
});

test("temporary verifier home, data and caches are cleaned on success and failure", async () => {
  let owned = "";
  assert.equal(await withVerificationDirectory("admitflow-cleanup-", async directory => {
    owned = directory; assert.ok(existsSync(join(directory, "home")));
    writeFileSync(join(directory, "tmp", "fixture"), "synthetic"); return 0;
  }), 0);
  assert.equal(existsSync(owned), false);
  await assert.rejects(withVerificationDirectory("admitflow-cleanup-", async directory => {
    owned = directory; throw new Error("synthetic failure");
  }));
  assert.equal(existsSync(owned), false);
  await assert.rejects(withVerificationDirectory("../invalid-", async () => 0));
});

test("actual failing subprocess stops the pipeline and launch/timeout/signal failures stay failures", { timeout: 30_000 }, async () => {
  await withVerificationDirectory("admitflow-process-", async directory => {
    const env = verificationEnvironment(process.env, "", directory);
    assert.equal(verificationExitCode(await spawnVerificationStage(stage, {
      cwd: directory, env, signal: new AbortController().signal,
    })), 0);
    let reports = 0;
    const code = await runVerificationStages([
      { ...stage, args: ["-e", "process.exit(7)"] },
      { ...stage, args: ["-e", "require('node:fs').writeFileSync('must-not-exist', 'wrong')"] },
    ], { cwd: directory, env, timeoutMs: 10_000, report: () => { reports++; } });
    assert.equal(code, 7); assert.equal(reports, 1);
    assert.equal(existsSync(join(directory, "must-not-exist")), false);
    for (const fixture of [
      { ...stage, command: join(directory, "missing-executable") },
      { ...stage, args: ["-e", "setInterval(()=>{},1000)"], timeoutMs: 200 },
      { ...stage, args: ["-e", "process.kill(process.pid,'SIGTERM')"] },
    ]) {
      const result = await spawnVerificationStage(fixture, { cwd: directory, env, signal: new AbortController().signal });
      assert.notEqual(verificationExitCode(result), 0);
    }
    return 0;
  });
});

test("an occupied fixture port is rejected without stopping its listener", async () => {
  const listener = createServer();
  await new Promise<void>(accept => listener.listen(0, "127.0.0.1", accept));
  try {
    const address = listener.address();
    assert.ok(address && typeof address !== "string");
    await assert.rejects(requireAvailablePorts([address.port]), /unavailable/);
    assert.equal(listener.listening, true);
  } finally { await new Promise<void>((accept, reject) => listener.close(error => error ? reject(error) : accept())); }
});
