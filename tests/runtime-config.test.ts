import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { runtimeConfiguration, type RuntimeRole } from "../src/lib/runtime-config";
import { readiness } from "../src/lib/readiness";
import { prepareEnvironment } from "../infra/entrypoint.mjs";
import { preflightResult } from "../scripts/preflight";
import { unpooledDatabaseUrl } from "../infra/migration-support";
import { verificationEnvironment } from "../scripts/verify.mjs";
import { withVerificationDirectory } from "../scripts/verification-support.mjs";

type Environment = Record<string, string | undefined>;
const key = Buffer.alloc(32, 17).toString("base64");
const web: Environment = {
  DATABASE_URL: "postgresql://fixture:fixture@database.invalid/app",
  WORKOS_API_KEY: "fixture-only", WORKOS_CLIENT_ID: "client_fixture",
  WORKOS_COOKIE_PASSWORD: "a".repeat(32), APP_BASE_URL: "https://app.example.com",
  NEXT_PUBLIC_WORKOS_REDIRECT_URI: "https://app.example.com/callback",
  KMS_KEY_ID: "fixture", REDIS_URL: "rediss://:fixture@queue.invalid:6379",
  INTAKE_CONTACT_KEYS: JSON.stringify([key]),
};
const worker: Environment = {
  DATABASE_URL: web.DATABASE_URL, KMS_KEY_ID: web.KMS_KEY_ID,
  REDIS_URL: web.REDIS_URL, INTAKE_CONTACT_KEYS: web.INTAKE_CONTACT_KEYS,
};
const migration: Environment = { DATABASE_URL_UNPOOLED: web.DATABASE_URL };

function parity(input: Environment, role: RuntimeRole, expectedVariable?: string) {
  const before = { ...input };
  const issues = runtimeConfiguration(input, role);
  const preflight = preflightResult(input, role);
  assert.deepEqual(preflight.issues, issues);
  assert.equal(preflight.ready, !issues.length);
  assert.equal(preflight.configurationOnly, true);
  assert.equal(preflight.databaseContacted, false);
  if (expectedVariable) {
    assert.ok(issues.some(issue => issue.variable === expectedVariable), expectedVariable);
    assert.throws(() => prepareEnvironment({ ...input, ADMITFLOW_PROCESS_ROLE: role }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes(issues[0].variable));
      assert.doesNotMatch(error.message, /canary-value|database\.invalid|queue\.invalid/);
      return true;
    });
  } else {
    assert.deepEqual(issues, []);
    const prepared = prepareEnvironment({ ...input, ADMITFLOW_PROCESS_ROLE: role });
    assert.deepEqual(runtimeConfiguration(prepared, role), []);
  }
  assert.deepEqual(input, before);
}

test("web, worker and migration use the same pure role contract without requiring unrelated services", () => {
  parity(web, "web"); parity(worker, "worker"); parity(migration, "migration");
  parity({ ...migration, REDIS_URL: "ignored", INTAKE_CONTACT_KEYS: "ignored", APP_BASE_URL: "ignored" }, "migration");
  parity({ ...worker, APP_BASE_URL: "ignored", NEXT_PUBLIC_WORKOS_REDIRECT_URI: "ignored" }, "worker");
  for (const base of [web, worker]) {
    const role = base === web ? "web" : "worker";
    parity({ ...base, KMS_KEY_ID: "", INTEGRATION_ENCRYPTION_KEY: key }, role);
    parity({ ...base, KMS_KEY_ID: "", INTEGRATION_ENCRYPTION_KEY: "canary-value" }, role, "INTEGRATION_ENCRYPTION_KEY");
    parity({ ...base, KMS_KEY_ID: " ", INTEGRATION_ENCRYPTION_KEY: key }, role, "KMS_KEY_ID");
    for (const value of ["0", "-1", "101", "1.5", " 8", "canary-value"]) parity({ ...base, DATABASE_POOL_SIZE: value }, role, "DATABASE_POOL_SIZE");
  }
  for (const origin of ["https://app.example.com", "https://app.example.com/", "https://app.example.com:8443"]) {
    parity({ ...web, APP_BASE_URL: origin, NEXT_PUBLIC_WORKOS_REDIRECT_URI: `${new URL(origin).origin}/callback` }, "web");
  }
  const split = { ...worker, REDIS_URL: "", REDIS_HOST: "queue.invalid", REDIS_TLS: "true", REDIS_PASSWORD: "fixture", REDIS_PORT: "6380" };
  parity(split, "worker");
  const prepared = prepareEnvironment({ ...split, ADMITFLOW_PROCESS_ROLE: "worker" });
  assert.equal(prepared.REDIS_PASSWORD, undefined);
  assert.equal(new URL(prepared.REDIS_URL).protocol, "rediss:");
  assert.throws(() => prepareEnvironment({ ...web, ADMITFLOW_PROCESS_ROLE: "unknown" }), /ADMITFLOW_PROCESS_ROLE/);
});

test("all required values fail closed when missing or whitespace, without disclosing values", () => {
  const required: [Environment, RuntimeRole, string[]][] = [
    [web, "web", ["DATABASE_URL", "WORKOS_API_KEY", "WORKOS_CLIENT_ID", "WORKOS_COOKIE_PASSWORD", "APP_BASE_URL", "NEXT_PUBLIC_WORKOS_REDIRECT_URI", "INTAKE_CONTACT_KEYS", "REDIS_URL"]],
    [worker, "worker", ["DATABASE_URL", "INTAKE_CONTACT_KEYS", "REDIS_URL"]],
    [migration, "migration", ["DATABASE_URL_UNPOOLED"]],
  ];
  for (const [base, role, names] of required) for (const name of names) for (const value of [undefined, "", " \n"]) parity({ ...base, [name]: value }, role, name);
});

test("database validation rejects malformed and pooled migration endpoints before any connection", () => {
  for (const value of ["https://canary-value.invalid/app", "postgres://database.invalid", "postgres:///app", "not-a-url", " postgres://database.invalid/app", "postgres://database.invalid/app#canary-value", "postgres://database.invalid/%zz"]) {
    parity({ ...web, DATABASE_URL: value }, "web", "DATABASE_URL");
    parity({ DATABASE_URL_UNPOOLED: value }, "migration", "DATABASE_URL_UNPOOLED");
    assert.throws(() => unpooledDatabaseUrl({ DATABASE_URL_UNPOOLED: value }));
  }
  const pooled = "postgres://fixture:canary-value@ep-fixture-pooler.ap-southeast-1.aws.neon.tech/app";
  parity({ ...web, DATABASE_URL: pooled }, "web");
  parity({ DATABASE_URL_UNPOOLED: pooled, DATABASE_URL: web.DATABASE_URL }, "migration", "DATABASE_URL_UNPOOLED");
  assert.throws(() => unpooledDatabaseUrl({ DATABASE_URL_UNPOOLED: pooled }), /pooler/);
  assert.throws(() => unpooledDatabaseUrl({ DATABASE_URL: web.DATABASE_URL }), /DATABASE_URL_UNPOOLED/);
});

test("canonical origin and exact callback rules reject normalization tricks", () => {
  for (const value of [
    "http://app.example.com", "https://canary-value@app.example.com", "https://app.example.com/path",
    "https://app.example.com/?", "https://app.example.com/#", "https://app.example.com/path/..",
    "https://APP.EXAMPLE.COM", " https://app.example.com", "https://app.example.com\n",
    "https:app.example.com", "https://app.example.com\\",
  ]) parity({ ...web, APP_BASE_URL: value }, "web", "APP_BASE_URL");
  for (const value of [
    "https://other.invalid/callback", "https://app.example.com/not-callback",
    "https://app.example.com/callback?", "https://app.example.com/callback#",
    "https://app.example.com/path/../callback", "https://app.example.com/callback\n",
  ]) parity({ ...web, NEXT_PUBLIC_WORKOS_REDIRECT_URI: value }, "web", "NEXT_PUBLIC_WORKOS_REDIRECT_URI");
  parity({ ...web, WORKOS_COOKIE_PASSWORD: "canary-value" }, "web", "WORKOS_COOKIE_PASSWORD");
});

test("intake accepts one to four canonical distinct 32-byte keys and rejects malformed lists", () => {
  const keys = Array.from({ length: 5 }, (_, index) => Buffer.alloc(32, index + 1).toString("base64"));
  for (let count = 1; count <= 4; count++) {
    for (const [base, role] of [[web, "web"], [worker, "worker"]] as const) parity({ ...base, INTAKE_CONTACT_KEYS: JSON.stringify(keys.slice(0, count)) }, role);
  }
  const invalid: unknown[] = [null, {}, key, [], [null], [1], ["short"], [key, key], keys, [Buffer.alloc(31).toString("base64")], ["A".repeat(42) + "B="], [key + "\n"], ["canary-value"]];
  for (const value of invalid) for (const [base, role] of [[web, "web"], [worker, "worker"]] as const) parity({ ...base, INTAKE_CONTACT_KEYS: JSON.stringify(value) }, role, "INTAKE_CONTACT_KEYS");
  parity({ ...web, INTAKE_CONTACT_KEYS: "not-json-canary-value" }, "web", "INTAKE_CONTACT_KEYS");
});

test("configuration errors never invoke readiness probes and return only safe status/mode", async () => {
  for (const change of [
    { INTAKE_CONTACT_KEYS: "canary-value" }, { NEXT_PUBLIC_WORKOS_REDIRECT_URI: "https://canary-value.invalid/callback" },
    { REDIS_URL: "redis://canary-value.invalid" }, { DATABASE_URL: "https://canary-value.invalid" },
  ]) {
    let probes = 0;
    assert.deepEqual(await readiness({ ...web, ...change }, async () => { probes++; return true; }), { status: "not-ready", mode: "hosted" });
    assert.equal(probes, 0);
    assert.ok(!JSON.stringify(preflightResult({ ...web, ...change }, "web")).includes("canary-value"));
  }
  assert.deepEqual(await readiness(web, async () => true), { status: "ready", mode: "hosted" });
  assert.deepEqual(await readiness(web, async () => { throw new Error("canary-value"); }), { status: "not-ready", mode: "hosted" });
  assert.deepEqual(await readiness(web, () => new Promise(() => {}), 5), { status: "not-ready", mode: "hosted" });
});

test("actual preflight CLI reports only names/reasons and never needs a live database", { timeout: 30_000 }, async () => {
  await withVerificationDirectory("admitflow-preflight-", async directory => {
    const safe = verificationEnvironment(process.env, "", directory);
    const run = (values: Environment) => spawnSync(process.execPath, [
      resolve("node_modules/tsx/dist/cli.mjs"), resolve("scripts/preflight.ts"), "--role", "web",
    ], { cwd: directory, env: { ...safe, ...web, ...values }, encoding: "utf8", timeout: 10_000 });
    const valid = run({});
    assert.ifError(valid.error); assert.equal(valid.status, 0);
    assert.deepEqual(JSON.parse(valid.stdout), { ready: true, role: "web", configurationOnly: true, databaseContacted: false, issues: [] });
    const invalid = run({ INTAKE_CONTACT_KEYS: "canary-value" });
    assert.ifError(invalid.error); assert.equal(invalid.status, 1);
    const report = JSON.parse(invalid.stdout);
    assert.equal(report.ready, false);
    assert.ok(report.issues.some((issue: { variable: string }) => issue.variable === "INTAKE_CONTACT_KEYS"));
    assert.doesNotMatch(invalid.stdout + invalid.stderr, /canary-value|database\.invalid|queue\.invalid/);
    return 0;
  });
});
