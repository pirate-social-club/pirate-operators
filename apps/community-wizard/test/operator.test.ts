import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { operatorOptions } from "../server/operator.ts";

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
