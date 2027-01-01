import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { operatorEnvironment, operatorOptions } from "../server/operator.ts";

const accountId = "a".repeat(32);
const projectId = "12345678-1234-1234-1234-123456789abc";
const settings = {
  name: "Operator fixture",
  slug: "operator-fixture",
  tld: "c22",
  accountId,
  subdomain: "fixture",
  projectId,
  environment: "staging",
  secretPath: "/communities/provider-fixture",
  acrHost: "identify-us-west-2.acrcloud.com",
  cloudconvert: false,
  moderationMode: "independent",
};

async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const directory = await mkdtemp(join(tmpdir(), "wizard-operator-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const state = join(directory, "restored");
  await mkdir(state, { mode: 0o700 });
  await writeFile(
    join(state, "setup.json"),
    JSON.stringify({
      version: 1,
      revision: 3,
      settings,
      secretStoreSite: "https://app.infisical.com",
      secrets: [],
      deployment: "failed",
      attempted: true,
    }),
    { mode: 0o600 },
  );
  const args = [
    "--state-dir",
    state,
    "--runner-secrets-path",
    "/communities/operator-fixture-runner",
  ];
  return { state, args, env: { PATH: process.env.PATH, HOME: directory } };
}

test("operator configuration requires explicit private state and a separate runner scope", async (t) => {
  const f = await fixture(t);
  const options = await operatorOptions(f.args, f.env);
  assert.equal(options.mode, "api-token");
  assert.equal(options.projectId, projectId);
  assert.equal(options.environment, "staging");
  for (const args of [
    [],
    ["--state-dir", "relative"],
    [...f.args, "--cloudflare-auth", "other"],
    [...f.args, "--cf-profile", "default"],
    ["--state-dir", f.state, "--runner-secrets-path", settings.secretPath],
    [...f.args, "--infisical-site", "https://wrong.invalid"],
    [...f.args, "--port", "0"],
  ])
    await assert.rejects(() => operatorOptions(args, f.env));
  await assert.rejects(
    () => operatorOptions([...f.args, "--cloudflare-auth", "cf-login"], f.env),
    /Cloudflare cf-login authentication is removed\. Use api-token with CLOUDFLARE_API_TOKEN in the folder given to --runner-secrets-path\./,
  );
  await writeFile(join(f.state, "runner.lock"), "1\n", { mode: 0o600 });
  await assert.rejects(() => operatorOptions(f.args, f.env), /locked/);
  assert.equal(await readFile(join(f.state, "runner.lock"), "utf8"), "1\n");
});

test("a child program gets the paths it needs and no ambient credential or setting", () => {
  const kept = {
    PATH: "/fixture/bin",
    HOME: "/fixture/home",
    TMPDIR: "/fixture/tmp",
    XDG_CONFIG_HOME: "/fixture/config",
    XDG_DATA_HOME: "/fixture/data",
    XDG_RUNTIME_DIR: "/fixture/run",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture/bus",
  };
  const ambient = "fixture-ambient-value-must-not-be-forwarded";
  const refused = Object.fromEntries(
    [
      "OPENAI_API_KEY",
      "CLOUDFLARE_API_TOKEN",
      "PIRATE_WIZARD_STATE_PASSWORD",
      "INFISICAL_TOKEN",
      "INFISICAL_CLIENT_SECRET",
      "NODE_OPTIONS",
      "FIXTURE_UNKNOWN_SETTING",
    ].map((name) => [name, ambient]),
  );
  const clean = operatorEnvironment({ ...refused, ...kept, CI: ambient });
  assert.deepEqual(clean, {
    ...kept,
    CI: "true",
    NO_COLOR: "1",
    BROWSER: "false",
    DO_NOT_TRACK: "1",
    CF_SEND_TELEMETRY: "false",
    INFISICAL_DISABLE_TELEMETRY: "1",
  });
  assert.ok(!("HOME" in operatorEnvironment({ PATH: kept.PATH, HOME: "" })));
});
