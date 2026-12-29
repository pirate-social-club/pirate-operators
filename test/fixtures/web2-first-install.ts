// A fresh primary can need a decision before attendance. A retry could
// lose the selection, repeat preparation, accept a partial decision or
// reuse changed files. Exercise the real installer journal and ingress gate.
import assert from "node:assert/strict";
import "./primary-service-key.ts"; // Disposable registrar pin only. No decision is issued.
import { directoryInstanceId } from "../../packages/community/shared-identity.ts";
import { sharedLeaf } from "./shared-ingress.ts";
import type { ComposeRequest } from "../../deploy/linux/web2-host-compose-cli.ts";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { hash } from "../../deploy/linux/backend-state.ts";
import { canonicalDigest } from "../../deploy/linux/installed-records.ts";
import type { HostIdentities } from "../../deploy/linux/web2-host-keys.ts";

// Resolve the composer only after the fixture has registered the public pin.
// Static imports link the entire module graph before the hook can run.
const { composeHostIngress } = await import("../../deploy/linux/web2-host-compose.ts");
const { hostComposeError, runHostCompose } = await import("../../deploy/linux/web2-host-compose-cli.ts");
const { h, hostServicesFixture } = await import("./web2-host-setup.ts");
const { authorFileList } = await import("../../deploy/linux/private-live-service.ts");

// Supply only disposable release inputs. The installer and composer own the
// request, receipt, policy, playback configuration and paired unit descriptions.
async function layout(root: string, hostname: string, communityId = h("c"), everything = false) {
  const every = everything ? await import("./every-feature.ts") : undefined;
  const services = await hostServicesFixture(communityId, ["live"]);
  const tls = await sharedLeaf(root, "DNS:" + hostname, hostname);
  const split = () => promisify(execFile)("/usr/bin/python3", ["-B", "deploy/linux/split-migrations.py",
    "apps/community-wizard/infra/migrations", JSON.stringify(["0002_first_song.sql", "0028_study_grader_v5.sql",
      "0029_live.sql", "0031_live_paid_orders.sql", "0033_song_engagement.sql"])]);
  const migrations = every ? await every.everyMigration()
    : JSON.parse((await split()).stdout) as { name: string; sha256: string }[];
  const plan = JSON.stringify({ schema: "pirate.linux-migration-plan/1", migrations });
  await writeFile(join(root, "migration-plan.json"), plan);
  const author = JSON.stringify(["source/deploy/bee-writer/private-live-author.ts", "toolchain/node"]);
  await mkdir(join(root, "toolchain"), { recursive: true });
  await writeFile(join(root, authorFileList), author);
  const files = Object.fromEntries([...migrations.map(m => ["sql/" + m.name, m.sha256]),
    ["migration-plan.json", hash(plan)], [authorFileList, hash(author)], ...[...(every ? ["operator.mjs", "dance-renderer.mjs"] : []),
      "application.mjs", "source/services/community-application.ts", "toolchain/node",
      "source/deploy/bee-writer/private-live-author.ts",
      ...["bee-proxy.mjs", "viewer-pieces.mjs", "install-writer.py", "one_server.py", "writer_binding.py"]
        .map(name => "source/deploy/bee-writer/" + name)].map(name => [name, hash(name)])]);
  return { tls, services: { ...services, live: { hostWallet: "0x" + "9".repeat(40),
    gnosisRpcUrls: ["https://gnosis-a.example", "https://gnosis-b.example"] } },
    bootstrap: { root: join(root, "release"), sourceHead: "a".repeat(40), sourceTree: "b".repeat(40), files,
      artifactDigest: h("1"), sourceDigest: h("2"), imageId: "sha256:" + "3".repeat(64) } };
}

async function compose(path: string, full: boolean) {
  if (full) {
    assert.deepEqual(await runHostCompose("primary-trust", path), { state: "challenge-only" });
    const saved = await runHostCompose("compose", path);
    // The same inputs must still fail the strict ingress check after a
    // successful preparation, including after a host review or a retry.
    const request: ComposeRequest = JSON.parse(await readFile(path, "utf8"));
    const { policy, identities } = JSON.parse(await readFile(join(request.output, "private-live.json"), "utf8"));
    const damaged = existsSync(join(request.facts.paths.state, "wizard/primary-approval.json"));
    await assert.rejects(composeHostIngress(request.facts, identities, { identities, hostFingerprint: policy.hostFingerprint }),
      damaged ? /hns_primary_approval_damaged/ : /hns_primary_approval_missing/);
    return saved;
  }
  const { facts, output }: ComposeRequest = JSON.parse(await readFile(path, "utf8"));
  if (existsSync(join(output, "receipt.json"))) return runHostCompose("compose", path);

  // Only exercise ingress for fresh files. No bootstrap, real machine ID,
  // registrar keys or service inputs are available to this fixture.
  const saved = JSON.parse(await readFile(join(output, "../../steps.json"), "utf8"));
  const identities: HostIdentities = saved.identities.identities;
  const ingress = await composeHostIngress(facts, identities, { identities, hostFingerprint: "8".repeat(64) });
  assert.equal(ingress.tls.kind, facts.primary ? "hns-primary" : "public-acme");
  return { files: { "provision.json": "f".repeat(64) }, review: {} };
}

// Only the provisioner's durable, unsigned prepare output. No host or signer.
async function prepare(path: string) {
  const cfg = JSON.parse(await readFile(path, "utf8"));
  const state = cfg.directories.provisionStateDirectory;
  const attemptId = "setup-1", commitmentDigest = "a".repeat(64), dockerSocketGid = 1;
  const { installationId, issuerDigest, bindingPolicyBody: policy } = cfg;
  const attempt = join(state, "attempts", attemptId);
  await mkdir(join(state, "attempts"), { recursive: true, mode: 0o700 });
  await mkdir(attempt, { mode: 0o700 });
  const save = (file: string, data: object) => writeFile(file, JSON.stringify(data), { mode: 0o600, flag: "wx" });
  const id = { installationId, issuerDigest, commitmentDigest };
  await save(join(state, "commitment.json"), { schema: "pirate.web2-host-provision-commitment-record/1",
    ...id, policyIssuedAt: policy.issuedAt, policyExpiresAt: policy.expiresAt, recordedAt: Date.now(),
    dockerSocketGid, unitRuntimeDirectory: cfg.directories.nativeRuntimeDirectory });
  await save(join(attempt, "attempt.json"), { schema: "pirate.web2-provision-attempt/1",
    ...id, attemptId, priorCommitment: null, createdAt: Date.now() });
  for (const [kind, body] of Object.entries({ bootstrap: cfg.bootstrapBody, "binding-policy": policy })) {
    const row = { kind, attemptId, issuerDigest, commitmentDigest, candidateDigest: canonicalDigest(body) };
    await save(join(attempt, "request-" + kind + ".json"), { schema: "pirate.web2-provision-signing-request/1", ...row, body });
    await save(join(attempt, "start-" + kind + ".json"), { schema: "pirate.web2-provision-signing-event/1", ...row,
      phase: "start", at: Date.now() });
  }
  return { ...id, attemptId, dockerSocketGid };
}

export async function firstInstall(t: TestContext, mode: string, feature: string,
  journey?: (provision: string, issuer: string, choices: string, identities: string) => Promise<void>) {
  let visited = false;
  const child = spawn("/usr/bin/python3", ["-I", "-B", "test/fixtures/web2-first-install.py", mode, feature, ...(journey ? ["journey"] : [])]);
  t.after(() => { child.kill(); });
  const closed = once(child, "close");
  let errors = "";
  child.stderr.on("data", chunk => { errors += chunk; });
  const lines = createInterface({ input: child.stdout });
  let firstValidation = true;
  let hasKey = false;
  const everything = feature === "all";
  let lookups = 0, pageLookups = 0;
  for await (const line of lines) {
    const { request, root, hostname, provision, evidence, interruptPlan, validate, ens, action, observedKey, identify,
      review, decision, approved, issuer, playbackConfig, choices, identities } = JSON.parse(line);
    if (approved) {
      assert(journey && !visited && mode === "member-approved" && choices && identities);
      t.mock.restoreAll(); // Retire the ENS-only fetch before using loopback.
      try {
        await journey(approved, issuer, choices, identities);
        visited = true;
      } finally {
        if (everything && visited) child.stdin.write("done\n"); // Setup runs again on the site that was visited.
        else {
          child.stdin.end("done\n");
          await closed;
        }
      }
      continue;
    }
    if (review) {
      const { createHostNames, readNamesConfiguration } = await import("../../deploy/linux/web2-host-names.ts");
      const cfg = await readNamesConfiguration(review);
      lookups = 0;
      const page = await createHostNames(cfg, mode === "member-visits" ? async ({ ensName }) => {
        lookups++;
        return { state: "rpc_unavailable" as const, ensName, reason: "ens_rpc_unavailable" };
      } : undefined);
      if (!cfg.member) {
        assert.deepEqual(cfg.offer, ["ens"]);
        const names = { hns: null, ens: decision === "replace" ? "other.eth" : "site.eth" };
        assert.equal((await page.save(names)).state, "saved");
        assert.equal((await page.finish(names)).state, "done");
        await page.done;
        pageLookups += lookups;
        t.diagnostic(JSON.stringify({ visit: "names", lookups }));
        child.stdin.write(JSON.stringify({ status: "done" }) + "\n");
        continue;
      }
      const native = "https://site.eth", gateway = native + ".limo";
      await assert.rejects(page.save({ origins: [] }));
      await assert.rejects(page.save({ origins: [gateway] }));
      await assert.rejects(page.save({ origins: [native, "https://other.eth"] }));
      const first = await page.save({ origins: [native] });
      const prior = JSON.parse(JSON.stringify(first)).member;
      const origins = mode === "member-approved" ? [native, gateway] : [native];
      const current = JSON.parse(JSON.stringify(await page.save({ origins }))).member;
      assert.deepEqual(current.origins, origins);
      await assert.rejects(page.finish({ digest: origins.length === 2 ? prior.digest : "0".repeat(64) }));
      assert.equal(lookups, 0);
      if (decision === "cancel") {
        child.stdin.write(JSON.stringify({ status: "closed" }) + "\n");
        continue;
      }
      assert.equal((await page.finish({ digest: current.digest })).state, "done");
      await page.done;
      child.stdin.write(JSON.stringify({ status: "done", origins, digest: current.digest }) + "\n");
      continue;
    }
    if (playbackConfig) {
      const { installedPlayback } = await import("../../deploy/linux/private-live-installed.ts");
      const raw = await readFile(playbackConfig, "utf8");
      const { policy } = JSON.parse(raw);
      const folder = join(policy.target.stateRoot, "private-playback");
      assert.equal(playbackConfig, join(folder, "private-live.json"));
      assert.equal(hash(await readFile(join(folder, "token"))), policy.live.privateWriter.playbackHash);
      assert(!existsSync(policy.currentAdmissionFile));
      assert(!existsSync(join(policy.bindingDirectory, "web2-original.json")));
      await assert.rejects(installedPlayback(raw), { code: "ENOENT", path: join(policy.bindingDirectory, "web2-launch.json") });
      t.diagnostic("Setup stopped before attendance. The installed peer refused the missing web2-launch.json.");
      child.stdin.write(JSON.stringify({ closed: true }) + "\n");
      continue;
    }
    hasKey = observedKey === true;
    lookups = 0;
    if (interruptPlan) {
      // Fail the first file write after open. Leave the real filesystem in
      // exactly the state the installer must handle on its next invocation.
      const handle = await open(request, "r");
      await handle.close();
      const fault = t.mock.method(Object.getPrototypeOf(handle), "writeFile", async () => {
        throw Error("fixture_plan_write");
      }, { times: 1 });
      try {
        await assert.rejects(runHostCompose("compose", request), /fixture_plan_write/);
      } finally {
        fault.mock.restore();
      }
      child.stdin.write(JSON.stringify({ error: "fixture_plan_write" }) + "\n");
      continue;
    }
    if (root && mode.startsWith("member")) {
      const base = await layout(root, hostname, journey || everything ? directoryInstanceId(6343, h("a")) : undefined, everything);
      const { web2Controller, web2Publisher } = await import("./web2-first-song-chain.ts");
      if (everything) {
        const { everyFeature, everyService } = await import("./every-feature.ts");
        Object.assign(base, { features: everyFeature, publisher: web2Publisher.address.toLowerCase(),
          services: await everyService(base.services.communityId, web2Controller.address.toLowerCase()) });
      } else if (journey) {
        Object.assign(base, { publisher: web2Publisher.address.toLowerCase() });
        Object.assign(base.services, { controller: web2Controller.address.toLowerCase(),
          songEngagement: { requested: true, veryAppId: "offline-song" } });
      }
      const { memberLayout } = await import("./member-launcher.ts");
      const member = await memberLayout(t, root, hostname, base.services.communityId, url => {
        lookups++;
        if (mode === "member-resolver" && url !== "https://rpc.example/") throw Error("fixture_offline");
        return hasKey;
      });
      const { redirectRecords } = await import("../../deploy/linux/web2-host-keys.ts");
      const records = redirectRecords(base.tls, member.phone.ipv4);
      child.stdin.write(JSON.stringify({ ...base, member, records }) + "\n");
      continue;
    }
    if (validate && firstValidation && (mode === "closure" || mode === "freshness")) {
      firstValidation = false;
      // Exercise the final checks on the same services bytes setup is about to pin.
      const input: ComposeRequest = JSON.parse(await readFile(validate, "utf8"));
      const data = JSON.parse(await readFile(input.services, "utf8"));
      if (mode === "closure") {
        const { verifyOperatorSigningHelperPreflight } = await import("../../packages/community-setup/operator-signing-preflight.ts");
        await assert.rejects(verifyOperatorSigningHelperPreflight({
          signingOrigin: data.signing.origin, expectedClosureSha256: data.signing.closureSha256,
          fetch: async () => assert.fail("unexpected signing helper fetch"),
        }), /operator_signing_closure_pin_invalid/);
      } else {
        const { evaluateProvisioningLifetimes } = await import("../../deploy/linux/web2-lifetime-preflight.ts");
        const report = await evaluateProvisioningLifetimes({ hostedEnrollmentPolicy: data.enrollment.policy,
          deployment: data.deployment });
        assert.equal(report.maxSafeBlockAge.status, "REFUSE_MAX_SAFE_BLOCK_AGE_MISMATCH");
        assert(report.refusals.some(row => row.status === report.maxSafeBlockAge.status));
      }
    }
    const reply = ens ? await runHostCompose(action, ens).catch(error => ({ error: hostComposeError(error) }))
      : identify ? await (everything ? (await import("./every-feature.ts")).everyIdentity(identify)
        : runHostCompose("identities", identify)).catch(error => ({ error: hostComposeError(error) }))
      : validate ? await runHostCompose("validate-playback", validate).catch(error => ({ error: hostComposeError(error) }))
      : evidence ? await runHostCompose("playback-attempt", evidence).catch(error => ({ error: hostComposeError(error) }))
      : provision ? await prepare(provision) : root ? await layout(root, hostname)
      : await compose(request, !["ordinary", "primary"].includes(mode)).catch(error => ({ error: hostComposeError(error) }));
    if (ens && action !== "ens") assert.equal(lookups, 0);
    if (action === "ens" && ["member-visits", "member-pointer", "member-resolver"].includes(mode)) assert(lookups > 0);
    if (mode === "member-fresh" && action === "validate-member" && reply && typeof reply === "object" && "error" in reply)
      t.diagnostic(JSON.stringify({ action, error: reply.error, lookups }));
    child.stdin.write(JSON.stringify(reply) + "\n");
  }
  assert.deepEqual(await closed, [0, null], errors);
  assert.equal(pageLookups, 0);
  assert.equal(visited, !!journey);
}
