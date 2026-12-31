import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hash } from "../deploy/linux/backend-state.ts";
import { bytes32, hashJson, object } from "../packages/community/common.ts";
import type { Ports } from "../harness/launch-break-inputs.ts";
import { canonicalDigest, signRecord } from "../deploy/linux/installed-records.ts";
import { SECRET_ROLES } from "../harness/launch-deploy.ts";
import { resourcesFor } from "../harness/launch-break-rules.ts";
import { machinePolicy } from "../harness/launch-break-approvals.ts";
import { clearLeftKey } from "../harness/launch-key-custody.ts";
import { runBreak } from "../harness/launch-break.ts";
import { emptyStartAnchor } from "../harness/launch-journal-values.ts";
import { runSetup } from "../harness/launch-setup.ts";
import { buildManagedWeb2WorkerBundle, MANAGED_WEB2_WORKER_ENTRIES } from "../harness/managed-package.ts";
import { collectorEntry, loadWorkerBuild, saveWorkerBuild, workerSources } from "../harness/managed-worker-prebundle.ts";
import { deployedBindings } from "./fixtures/deployed-worker-bindings.ts";
import { projects, saved, setupInputs } from "./fixtures/setup-inputs.ts";
import { accountId, accountInventory, completeFile, launchSelection, launchWorkers, registrationWorker } from "./fixtures/launch-install-shape.ts";
import { buildRegistrationFromInput } from "../harness/managed-registration-cli.ts";
import { disposableIssuer, finished, root as repo } from "./fixtures/synthetic-launch-signing.ts";
import { signer } from "./fixtures/origin-signer.ts";
import { a, h } from "./fixtures/web2-directory.ts";

const workerFolder = await mkdtemp(join(tmpdir(), "launch-workers-"));
after(() => rm(workerFolder, { recursive: true, force: true }));
const identitiesOf = <T extends { roles: object }>(saved: T) => (role: string, value: unknown) => ({ ...saved, roles: { ...saved.roles, [role]: value } });
const variants = new Map<boolean, ReturnType<typeof launchWorkers>>();
function workersFor(primary: boolean) {
  if (!variants.has(primary)) variants.set(primary, launchWorkers(join(workerFolder, primary ? "primary.json" : "ordinary.json"), primary));
  return variants.get(primary)!;
}

// Build the same inputs as the terminal fixture. A stale source must fail
// before delivery checks, even for an entry still awaiting bundle review.
async function staleWorkers(dir: string, primary: boolean) {
  const bundles = await Promise.all(MANAGED_WEB2_WORKER_ENTRIES.map(({ kind, entry }) =>
    buildManagedWeb2WorkerBundle(primary && kind === "recognition" ? collectorEntry : entry)));
  const [publishing, recognition] = bundles.map(bundle => bundle.outputFiles![0].text);
  const path = join(dir, "fresh.json");
  const { sha256 } = await saveWorkerBuild(path, { publishing, recognition }, await workerSources(bundles), primary);
  await loadWorkerBuild({ path, sha256 }, primary);
  const artifact = JSON.parse(await readFile(path, "utf8"));
  const source = primary ? "harness/managed-package.ts" : "services/managed-publishing-worker.ts";
  artifact.sourceHashes[source] = h("0");
  const stale = join(dir, "stale.json"), bytes = saved(artifact);
  await writeFile(stale, bytes, { mode: 0o600, flag: "wx" });
  return { path: stale, sha256: hash(bytes) };
}

// A host may lag the chain, a command may return an ambiguous receipt,
// or the operator may restart during either review or after dispatch.
// Use the real file and resume paths.
// Only the command, provider and terminal boundaries are simulated.
// The setup scenarios use the single start. There the Wizard may hold another
// wallet or community than the settings, the settings may change between two
// starts, the service may already be open, the owner may not come back for
// approval 2, and the program may stop between any two of its steps.
// After opening, the service must close by itself, whatever happens: a wrong
// manifest or credential must show before opening; the network may be gone for
// a short time or past the limit; the opening may lose its answer or never take
// effect; the registration may be sent and never settle, or fail; closing may
// get no answer at first; and the program may stop at any point.
// Preparing and sealing is one command. It may stop before the preparation is
// recorded or before the seal is saved, where it must be repeated, or after it,
// where it must never be. The empty catalog and the Workers are read while the
// program signs: that must not hold up the signing, a refused read must be made
// again, and one that has become old must not be used, nor one from before a Worker was
// added or deployed again. If that happens later still, nothing is deployed before
// the next start. Closing registration deploys that service's own Worker again, and this
// may fall between the two looks at the account: it must not stop the deployment.
// Before registration is opened by hand, the check must name a Worker file for the other
// kind of address, and a registrar whose package the closing command would refuse.
// Nor may it pass a value or a file that is compared only after approval 2, when
// the plan cannot be changed any more, nor one that a signer or the seal refuses then.
// It must name each one, and no other.
// A Handshake site whose registration was opened by hand signs its posting source
// too, and may stop after any step, that one included.
// Opened by hand, the registration may be sent and then refused: the service must
// still be closed. The next start may come a day later, when the approvals
// have ended. The deployment may stop after its claim and before its intent, with
// or without files that a power cut leaves, or after its intent and before it creates
// anything: nothing was deployed, and it begins again.
// It may also outlive the program, and save its intent and outcome while the next
// start already looks, or deploy later: then it only recovers. The killed command may have left the signing key in memory.
// The login to the approvals runs beside the deployment. It may fail once or for
// good, or still run when the deployment fails: it must be named, must not hide or
// repeat the deployment, and must have ended when the program stops.
// The tools themselves may have a fault that stops the readback after the one
// deployment. Repaired tools may go on with the same plan, but only the reviewed
// ones: a wrong file, plan or folder, or a second file, must change nothing, and
// neither may anything finished or sent happen again.
// Attach and health follow approval 4. The registration may not be safe yet then,
// which must not stop the setup, and nothing before them may be repeated.
const heldRefusals: Record<string, RegExp> = {
  "setup-primary-missing": /break_unconfirmed/, "setup-practice-changed": /break_unconfirmed/,
  "setup-primary-ordinary": /install_prebundle_entry_changed/,
  "setup-stale-source": /install_prebundle_source_changed/, "setup-primary-stale-source": /install_prebundle_source_changed/,
  "setup-service-profile": /break_unconfirmed/, "setup-catalog-digest": /break_unconfirmed/, "setup-catalog-namespace": /break_unconfirmed/,
};
const forbidden: Record<string, string> = {
  tested: "sign", folder: "sign", owner: "sign", publisher: "sign", origin: "sign", configuration: "sign",
  learning: "sign", tracks: "sign", others: "sign", name: "sign", release: "sign", trust: "sign", package: "deploy", occupied: "deploy", stale: "deploy",
  extraBinding: "seal", extraRuntimeBinding: "seal", bundle: "seal", generation: "stage", credential: "stage", profile: "stage", "packet-terms": "stage",
  foreign: "attach-health", signature: "recognition", activation: "attach-health",
  "setup-wallet": "plan", "setup-community": "arm-service", "setup-open": "approved",
  ...Object.fromEntries(Object.keys(heldRefusals).map(key => [key, "arm-service"])),
  "setup-manifest": "approved", "setup-credential": "arm-service", "setup-failed": "observe-inclusion",
  "close-refused": "stage", "close-refused-late": "stage", "stopped-open": "sign", "sent-refused": "observe-inclusion",
};
for (const named of ["normal", "songs-only", "lost", "next-day", "old-look", "before", "after", "paste-next-day",
  "evidence-beside", "evidence-refused", "evidence-old", "evidence-added", "evidence-redeployed", "account-changed",
  "deploy-unbegun", "deploy-killed", "deploy-planless", "deploy-late", "deploy-running", "close-slow", "close-lost", "close-redeploys", "setup", "setup-interrupted", "setup-late", "setup-changed",
  "setup-primary", "setup-primary-retained", "setup-primary-unknown", "setup-primary-refused", "setup-primary-planned",
  "setup-outage", "setup-offline", "setup-cut", "setup-sent", "setup-sent-soon", "setup-unsettled", "setup-lost-opening", "setup-no-opening", "setup-busy", "setup-given-up", "setup-planned", "setup-plan-unanswered",
  "lost-preparation", "lost-registration", "lost-recognition", "lost-seal", "seal-tomorrow", "sealed-tomorrow", "paste-tomorrow", "left-key", "left-key-late", "left-key-unknown",
  "absent-registration", "absent-recognition", "absent-seal", "safe-behind", "lost-attach", "login-once", "login-refused",
  "hand-primary", "hand-primary-after", "hand-primary-successor",
  ...Object.keys(forbidden)]) test("attended handoff / " + named, async t => {
  // The same scenarios with a Handshake main address and registration opened by hand.
  const byHand = named.startsWith("hand-primary"), scenario = byHand ? named.slice("hand-primary-".length) || "normal" : named;
  const successor = scenario === "successor", lost = scenario === "lost" || successor;
  const dir = await mkdtemp(join(tmpdir(), "launch-break-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const save = async (path: string, body: unknown) => {
    const value = saved(body);
    await writeFile(path, value, { mode: 0o600, flag: "wx" });
    return hash(value);
  };
  const read = async (path: string) => JSON.parse(await readFile(path, "utf8"));
  const site = "pirate-example", prefix = site + "-publish", primary = byHand || scenario.startsWith("setup-primary");
  const now = Date.now(), inputs = setupInputs(prefix, now, { songs: scenario === "tracks" ? 1 : 0 });
  const delayed = scenario.endsWith("next-day"), tomorrow = scenario.endsWith("-tomorrow");
  if (delayed || tomorrow || scenario === "evidence-old") t.mock.timers.enable({ apis: ["Date"], now });
  const service = disposableIssuer(inputs.serviceTrust.keyId), sealIssuer = signer(inputs.inputsTrust.keyId);
  inputs.identities.roles.serviceIssuer.trust = inputs.serviceTrust = service.trust;
  inputs.identities.roles.managedInputs.trust = inputs.inputsTrust = sealIssuer.trust;
  const fixture = await launchSelection(site, dir, inputs.binding, primary, scenario === "songs-only");
  Object.assign(fixture.services, { managedInputsTrust: inputs.inputsTrust });
  const { request, preview, registrationOriginal, deployment: profile } = fixture;
  const { hostPolicy, trust, preparation } = request.selection;
  if (scenario === "setup-service-profile" || scenario.startsWith("setup-catalog-")) {
    const { sha256: _digest, ...body } = fixture.services.recognition;
    if (scenario === "setup-service-profile") body.origin = "https://other.example";
    if (scenario === "setup-catalog-digest") body.providerBindingSha256 = h("9");
    if (scenario === "setup-catalog-namespace") body.namespace = h("9");
    const recognition = { ...body, sha256: hashJson(body) };
    fixture.services.recognition = recognition;
    // Isolate the catalog comparison by keeping both profiles identical.
    if (scenario.startsWith("setup-catalog-")) {
      const { config } = preparation;
      preparation.config = { ...config, policies: { ...config.policies, recognition } };
      preview.binding.configurationSha256 = hashJson(preparation.config);
    }
  }
  const { config } = preparation;
  const { enrollmentId: id, communityId } = preview.binding, { transactionHash } = registrationOriginal;
  const input = { plan: preparation, enrollment: { enrollmentId: id, communityId,
    operations: [{ kind: "registration", state: "consumed", transactionHash }] }, deployment: profile };
  if (scenario === "owner") preview.binding.controller = "other";
  if (scenario === "publisher") preview.binding.publisher = "other";
  if (scenario === "origin") preview.binding.origin = "https://other.example";
  if (scenario === "setup-community") preview.binding.communityKey = h("9");
  const resealed = ["lost-preparation", "absent-seal", "seal-tomorrow", "paste-tomorrow"].includes(scenario);
  const setup = scenario.startsWith("setup"), work = join(dir, "work");
  const attempt = join(work, scenario === "setup-interrupted" ? "attempt-3" :
    ["setup-planned", "setup-late", "setup-offline", "setup-cut", "setup-lost-opening", "setup-no-opening"].includes(scenario) ? "attempt-2" : "attempt-1");
  const origin = setup ? join(attempt, "journal") : dir;
  if (setup) await mkdir(work, { mode: 0o700 });
  else await save(join(dir, "preview.json"), preview);
  const review = hashJson(preview);
  const release = { sourceHead: "d".repeat(40), sourceTree: "e".repeat(40),
    artifactDigest: "0x" + "d".repeat(64), sourceDigest: "0x" + "e".repeat(64) };
  const tools = { schema: "pirate.operator-tools/1", sourceHead: release.sourceHead,
    sourceTree: release.sourceTree, listSha256: "f".repeat(64) };
  const host = { schema: "pirate.linux-web2-install-plan/1", installationId: site, generation: 1,
    planId: "web2-" + id.slice(2), releaseArtifactDigest: release.artifactDigest, releaseSourceDigest: release.sourceDigest,
    draft: { name: config.app.label, origin: config.app.origin, configuration: config, enrollment: input.enrollment, deployment: input.deployment } };
  const files = {
    tools: scenario === "tested" || scenario === "setup-manifest" ? { ...tools, sourceHead: "a".repeat(40) } : tools,
    release: { schema: "pirate.linux-web2-release-build-manifest/1", profile: "web2-first-song/1", ...release },
    ...inputs, request, policy: fixture.policy, binding: fixture.catalog,
    credential: { ref: "service-auth", generation: scenario === "setup-credential" ? 2 : 1, sha256: id },
    services: scenario === "setup-primary-missing" ? { recognition: fixture.services.recognition, communityId }
      : scenario === "learning" ? { ...fixture.services, learning: {} }
      : scenario === "setup-practice-changed" ? { ...fixture.services, learning: { contract: a("8") } } : fixture.services,
    others: scenario === "others" ? { otherCatalogs: [], more: true } : { otherCatalogs: [] },
  };
  const pins = Object.fromEntries(await Promise.all(Object.entries(files).map(async ([key, value]) => {
    const path = join(dir, key + ".json");
    return [key, { path, sha256: await save(path, value) }];
  })));
  pins.workers = scenario.endsWith("-stale-source") ? await staleWorkers(dir, primary)
    : await workersFor(primary && scenario !== "setup-primary-ordinary");
  const base = { schema: "pirate.launch-break/1", pins, site, name: config.app.label, prefix, review, clientId: "client", operatorProfile: "operator.name+site@example.invalid",
    admin: "fixture", state: "/state", admission: "registration", period: "first",
    publishingOrigin: "https://" + prefix + ".example", rpcOrigin: "https://rpc.example",
    ...projects,
    accountId, cloudTokenId: "b".repeat(32), bootstrapTokenId: "c".repeat(32) };
  const root = join(origin, "publishing-break");
  const fixed = { packageDir: join(root, "package", "deployment"), stateDir: join(root, "state") };
  const credential = { keyReference: "service-auth", generation: 1, sha256: id };
  const cloud = resourcesFor(prefix), plan = base;
  const wrong = "0x" + "2".repeat(64);
  if (scenario === "name") host.draft.name = "different";
  if (scenario === "release") host.releaseSourceDigest = "0x" + "f".repeat(64);
  if (scenario === "configuration") host.draft.configuration = { ...config, policies: { ...config.policies, admission: { version: "other/1", sha256: h("2") } } };
  const path = join(dir, "plan.json"), pin = await save(path, plan);
  const { request: _request, credential: _credential, ...known } = pins;
  const { review: _review, name: _name, ...common } = base;
  const complete = join(dir, "complete.json");
  const settings = { ...common, schema: "pirate.launch-setup/1", directory: work,
    approved: { origin: config.app.origin, controller: scenario === "setup-wallet" ? "0x" + "9".repeat(40) : config.controller,
      publisher: config.publisher, communityKey: config.communityKey },
    pins: { ...known, complete: { path: complete, sha256: await save(complete, completeFile) } } };
  const settingsFile = join(dir, "settings.json"), settingsPin = await save(settingsFile, settings);
  let look = join(dir, "look.json");
  const first = { schema: "pirate.launch-rights/1", pin: setup ? settingsPin : pin, number: 1,
    previous: null, lookedAtMs: scenario === "old-look" ? now - 22 * 3600000 - 60000 : now, machine: { roles: ["read-this-folder"], groupRoles: [], additionalPrivileges: [],
      folderGrants: [], temporary: [] }, canCreate: !scenario.startsWith("paste-"), role: "administrator" };
  let lookPin = await save(look, first);
  let toolsList = tools.listSha256, takeover: { file: string; sha256: string } | undefined;
  const events: string[] = [];
  const grants = new Map<string, string>(), versions = new Map<string, number>();
  const memory = join(dir, "memory"), keyFolder = join(memory, "pirate-launch-signing");
  await mkdir(memory, { mode: 0o700 });
  // As a killed signing command leaves it.
  const leaveKey = async () => {
    await mkdir(keyFolder, { mode: 0o700 });
    await writeFile(join(keyFolder, "key.der"), "disposable", { mode: 0o600 });
    if (scenario === "left-key-unknown") await writeFile(join(keyFolder, "other"), "disposable", { mode: 0o600 });
  };
  let commitment = "", seal = "", handback = "", exports = 0, reads = 0;
  let activated = false, losses = 10, pastes = 0, observations = 0;
  let deployed!: () => void;
  const deployment = new Promise<void>(resolve => { deployed = resolve; });
  let signed!: () => void, captures = 0, looks = 0;
  const signatures = new Promise<void>(resolve => { signed = resolve; });
  let firstLook!: () => void, closedAgain!: () => void, redeployed = false;
  const looked = new Promise<void>(resolve => { firstLook = resolve; }), redeploy = new Promise<void>(resolve => { closedAgain = resolve; });
  const notices: string[] = [];
  let armed = scenario === "setup-open", late = ["setup-late", "setup-offline", "setup-cut"].includes(scenario), asked = 0;
  // The registration of the fixture service, and what the server knows of it.
  let polls = 0, openedAt = 0, longest = 0, busy = scenario === "setup-busy" ? 3 : 0;
  const sent = scenario === "setup-sent" || scenario === "setup-unsettled", timedOut = late || sent || primary && setup;
  let primaryPhase = byHand ? "signed" : "unprepared";
  const intents = new Set<string>(), guards: number[] = [];
  const output = async (operation: string, file: string, data: unknown) => {
    // Signed or not, nothing was saved. The same command signs the same input again.
    if (scenario === "absent-" + operation && !absences++) throw Error("absent");
    await save(file, data);
    if (scenario === "lost-" + operation) throw Error("lost");
  };
  const interruptions = new Set<string>();
  let foreignRegistrar = false, takeovers = 0;
  let stateDir = "", absences = 0, planned = 0, finishing: [string, string][] = [];
  let opened = 0, dropped = false, logins = 0, loggingIn = 0, repaired = false;
  const ports: Ports = {
    wait: async ms => {
      if (!timedOut) return;
      t.mock.timers.tick(ms);
      // Files are still written at real speed.
      await new Promise(done => setTimeout(done, 1));
    },
    guard(request, digest, closeAtMs) {
      assert(!armed && request.endsWith("/request.json"), "the guard starts before the opening");
      assert.equal(digest, review);
      guards.push(closeAtMs - Date.now());
    },
    notice(line) {
      notices.push(line);
      if (scenario === "deploy-late" && line.includes("stopped before it created anything"))
        for (const [name, body] of [["deploy-intent", { phase: "dispatching", marksCreation: true }], ["bootstrap-outcome", {}]] as const)
          writeFileSync(join(stateDir, name + ".json"), saved(body), { mode: 0o600 });
      if (scenario === "setup-interrupted" && /^(Preparing|Prepared|Opening|Registration is open)/.test(line)) {
        const point = line.split(" ").slice(0, 3).join(" ");
        if (!interruptions.has(point)) {
          interruptions.add(point);
          throw Error("interruption");
        }
      }
      if (/registration may be open|containment/i.test(line))
        assert(line.includes('node harness/enrollment-origin-cli.ts disarm "$REQUEST" "$REVIEW"'));
      const match = /^(Starting|Checked) ([a-z-]+)/.exec(line);
      if (!match || interruptions.has(match[2]!)) return;
      if (scenario === "before" && line.startsWith("Starting ") || scenario === "after" && line.startsWith("Checked ")) {
        interruptions.add(match[2]!);
        throw Error("interruption");
      }
    },
    paste(_, values, digest) {
      assert(scenario.startsWith("paste-"));
      assert.equal(digest, hash(JSON.stringify(values)));
      assert.equal(activated, pastes++ === (tomorrow ? 2 : 1));
      for (const [key, value] of Object.entries(values)) {
        assert(!grants.has(key) || tomorrow && pastes === 2);
        grants.set(key, value);
        versions.set(key, (versions.get(key) ?? 0) + 1);
      }
    },
    release: async () => scenario === "folder" ? "c".repeat(64) : toolsList,
    registrar: async (directory, digest) => {
      assert.deepEqual([directory, digest], [request.deployment, request.target.packageDigest]);
      if (foreignRegistrar) throw Error("stock_dependencies_changed");
    },
    hostPlan: (original, anchor) => {
      assert.deepEqual(anchor, trust);
      if (scenario === "trust") throw Error("signature");
      return original;
    },
    registration: input => buildRegistrationFromInput(input, service.trust),
    package: async (_, __, expected) => {
      const inputs = structuredClone(expected), publishing = object(inputs.publishing);
      // The strict package reader refuses a key without an address.
      if (scenario === "songs-only") assert(!Object.hasOwn(publishing, "privatePracticeTargets"));
      else assert.deepEqual(publishing.privatePracticeTargets, { [communityId]: a("4") });
      if (scenario === "package") Object.assign(object(inputs.publishing), { privatePracticeTargets: { [communityId]: "wrong" } });
      if (primary) assert.deepEqual(inputs.installation, { hostPolicy, trust, hostPolicyHash: preview.binding.hostPolicyHash,
        issuerHash: preview.binding.issuerHash });
      return { inputs, bundles: [id, id] };
    },
    packet: () => ({ profileHash: id, generation: 1, credential, transaction: transactionHash }),
    activation: async () => {
      if (scenario === "activation") throw Error("no authenticated activation");
      if (scenario === "foreign") grants.set("MANAGED_ACCESS_APPROVAL_ATTACH", "foreign");
      if (!activated && delayed) t.mock.timers.setTime(now + 25 * 3600000);
      activated = true;
    },
    // One process plans, and opens only with the review it gave. In setup-given-up
    // it has ended by then, and in setup-plan-unanswered the network is gone at first.
    opening(request) {
      opened++;
      dropped = false;
      return { planned: scenario === "setup-plan-unanswered" ? Promise.resolve({ error: "origin_unconfirmed_preserve_journal" })
        : ports.command("enrollment-origin-cli", ["plan", request]),
      async arm(digest) {
        assert(!dropped);
        if (scenario === "setup-given-up" || scenario === "setup-plan-unanswered") return { error: "opening_not_confirmed" };
        return ports.command("enrollment-origin-cli", ["arm-service", request, digest]);
      }, drop() { dropped = true; } };
    },
    leftKey: () => clearLeftKey(memory),
    approvals: async () => ({
      replace: async (at, value) => {
        assert.equal(scenario, "seal-tomorrow");
        assert(JSON.parse(grants.get(at.secretName)!).validUntilMs < Date.now());
        grants.set(at.secretName, value);
        versions.set(at.secretName, 2);
        // The value is saved, only the answer is lost.
        throw Error("lost");
      },
      has: async at => {
        logins++;
        if (lost && logins === 1) {
          loggingIn++;
          await deployment;
          await new Promise(done => setTimeout(done, 300));
          loggingIn--;
        }
        if (scenario === "login-once" && logins === 1 || scenario === "login-refused" && !repaired) throw Error("login");
        return grants.has(at.secretName);
      },
      read: async at => ({ value: grants.get(at.secretName)!, version: versions.get(at.secretName) ?? 1 }),
      writer: async () => ({ create: async (at, value) => { if (/ATTACH|HEALTH/.test(at.secretName)) assert(activated);
        assert(!grants.has(at.secretName)); grants.set(at.secretName, value); } }),
    }),
    host: async (_, action, data) => {
      if (action === "registration" && losses-- > 0) return { connectionLost: true };
      if (scenario === "sent-refused") {
        assert.equal(action, "registration");
        if (++polls > 1) throw Error("stopped");
        return { state: "waiting", sent: true };
      }
      if (action === "registration" && setup) {
        polls++;
        if (scenario === "setup-failed") throw Error("stopped");
        if (scenario === "setup-outage" && polls < 40) return { connectionLost: true };
        if ((scenario === "setup-offline" || scenario === "setup-cut") && late && Date.now() - now < 40 * 60_000) return { connectionLost: true };
        // The server knows the signature a few seconds before the block.
        if (scenario === "setup-sent-soon" && polls < 15) return { state: "waiting", sent: true };
        // The owner closes the page after sending and comes back an hour later.
        if (sent && Date.now() - now < 60 * 60_000)
          return { state: "waiting", ...(scenario === "setup-sent" ? { sent: true } : {}) };
      }
      if (action === "approved") {
        if (++asked === 1) return { waiting: true };
        events.push(action);
        return { name: config.app.label, preparation: input.plan, hostPolicy, hostTrust: trust, credential: files.credential };
      }
      if (action === "registration" && (late || primary && primaryPhase !== "signed")) return { state: "waiting" };
      events.push(action);
      if (action === "registration") return { state: "consumed", enrollmentId: id, transactionHash };
      if (action === "records") return { input: { schema: "pirate.public-registration-input/1", ...input },
        plan: { planId: host.planId, planDigest: canonicalDigest(host) }, original: host };
      if (action === "stage") {
        assert(notices.some(line => line.includes("limits and dates match the accepted terms")), "compared before staging");
        handback = hashJson(data!.receiver);
        return { sealDigest: seal, admitted: false };
      }
      if (action === "receipt") {
        // It exists only after the owner's press, so the press is invited first.
        assert(notices.some(line => line.includes("may press Approve once")));
        if (++reads === 1) return { error: "install_receipt_unavailable" };
        return { handbackDigest: handback, sealDigest: seal, commitment, recordDigest: hashJson((await read(join(fixed.stateDir, "sealed.json"))).record),
          credentialDigest: hashJson({ keyReference: "service-auth", generation: 1, sha256: id }) };
      }
      if (action === "before-approval") return { pending: false };
      assert.equal(action, "activation");
      return { activation: {}, applied: {} };
    },
    command: async (name, args) => {
      const get = (key: string) => args[args.indexOf("--" + key) + 1]!;
      const action = args.includes("--action") ? get("action") : args[0];
      if (name === "enrollment-origin-cli") {
        events.push(action);
        if (action === "ready") return { phase: armed ? "armed" : "disarmed" };
        if (action === "observe") return { phase: primary ? primaryPhase : sent ? "dispatched" : "unprepared", review };
        if (action === "plan") {
          const request = await read(args[1]!);
          assert.equal(request.deployment, "/service");
          if (scenario === "setup-primary-refused") throw Error("registration_claim_unresolved");
          if (!await lstat(join(request.journal, "preview.json")).catch(() => null)) await save(join(request.journal, "preview.json"), preview);
          // The program is stopped after the plan was saved and before it opens.
          if ((scenario === "setup-planned" || scenario === "setup-primary-planned") && !planned++) throw Error("stopped");
          return { phase: "disarmed", review };
        }
        if (action === "arm-service") {
          assert.equal(args[2], review);
          const first = !intents.has(args[1]!);
          intents.add(args[1]!);
          if (scenario === "setup-primary-unknown") return { error: "arm_outcome_unknown_do_not_retry" };
          if (scenario === "setup-no-opening" && intents.size === 1) return { error: "arm_outcome_unknown_do_not_retry" };
          if (first) openedAt = Date.now();
          armed = true;
          if (scenario === "setup-lost-opening" && intents.size === 1) throw Error("no answer");
          return { phase: "armed", review };
        }
        if (action === "disarm") {
          // The whole connection is gone, not only the one to the server.
          if (busy-- > 0 || scenario === "setup-cut" && late && Date.now() - now < 40 * 60_000) return { error: "origin_unconfirmed_preserve_journal" };
          if (setup && !intents.has(args[1]!)) return { error: "missing_arm_intent" };
          if (setup && !armed) return { error: "arm_outcome_unknown_do_not_retry" };
          longest = Math.max(longest, Date.now() - openedAt);
          armed = false;
          // A slow close must not hold up the deployment, only the server.
          if (scenario === "close-slow" || scenario === "close-refused-late") await deployment;
          if (scenario === "close-redeploys") await looked;
          redeployed = true;
          closedAgain();
          if (scenario.startsWith("close-refused") || scenario === "close-lost" && events.filter(x => x === "disarm").length === 1)
            throw Error("no answer");
          events.push("closed");
          return { phase: "contained", review };
        }
        if (scenario === "stopped-open") throw Error("unreadable registration");
        const inclusionFile = ++observations === 1 ? "inclusion.json" : "inclusion-2.json";
        if (!await read(join(origin, inclusionFile)).catch(() => null))
          await save(join(origin, inclusionFile), { transactionHash, communityId, review, blockHash: observations === 1 ? id : wrong });
        return { phase: "included", review, inclusionFile };
      }
      if (name === "launch-registration-export") {
        // A replaced block needs the service again, so it waits for closing. The
        // scenarios with a slow close keep the block.
        const kept = ["close-slow", "close-refused-late", "close-redeploys"].includes(scenario);
        if (++exports === 1 && !kept) return { error: "registration_export_observation_changed" };
        assert.equal((await read(get("observation"))).blockHash, kept ? id : wrong);
        return { ok: true, transactionHash, communityId, rpcOrigin: plan.rpcOrigin, includedBlock: "1",
          fileSha256: await save(get("output"), registrationOriginal) };
      }
      if (name === "launch-key-custody" || name === "launch-managed-login") {
        const called = name === "launch-key-custody" ? action : args[2];
        const operation = called === "init-seal" ? "seal" : called;
        events.push(operation);
        if (operation === "registration") events.push("sign");
        if (operation === "seal") {
          assert.equal(called, "init-seal");
          for (const part of ["INIT", "SEAL"])
            assert(JSON.parse(grants.get("MANAGED_ACCESS_APPROVAL_" + part)!).validUntilMs > Date.now() + 15 * 60_000);
          if (["lost-preparation", "seal-tomorrow", "paste-tomorrow"].includes(scenario) && events.filter(x => x === "seal").length === 1) throw Error("lost");
          if (!await lstat(join(fixed.stateDir, "initialized.json")).catch(() => null)) await save(join(fixed.stateDir, "initialized.json"), {});
          if (scenario === "absent-seal" && events.filter(x => x === "seal").length === 1) throw Error("absent");
          const packet = { commitment, initialized: hashJson({}), record: sealIssuer.sign({
            schema: "pirate.linux-web2-managed-service-inputs/1", installationId: site, serviceTrust: service.trust, publisherPolicy: files.policy,
            ...(primary ? { collector: (await read(join(root, "signed-recognition.json"))).body.collector } : {}),
            registration: await read(join(root, "signed-registration.json")), managedProfileHash: scenario === "profile" ? wrong : id, managedProfileGeneration: scenario === "generation" ? 2 : 1 }) };
          if (scenario === "credential") packet.record.body.registration.body.credential.sha256 = wrong;
          if (scenario === "packet-terms") packet.record.body.registration.body.grant.limits = { songs: 9 };
          seal = hashJson(packet);
          await output(scenario === "absent-seal" ? "sealed" : operation, join((await read(get("config"))).stateDir, "sealed.json"), packet);
          if (scenario === "sealed-tomorrow") throw Error("lost");
          if (scenario === "left-key" || scenario === "left-key-unknown") {
            await leaveKey();
            throw Error("killed");
          }
          return { ok: true, command: called, digest: seal, keyRemoved: true, commandProcesses: "stopped" };
        }
        if (name === "launch-managed-login") {
          if (scenario === "left-key-late" && operation === "attach-health") await leaveKey();
          // It failed there. The same command tries again with the approvals that it has.
          if (scenario === "lost-attach" && !absences++) {
            finishing = [...grants];
            throw Error("lost");
          }
          if (scenario === "lost-attach") assert.deepEqual([...grants], finishing);
          // First behind the registration, then past it but too old.
          if (scenario === "safe-behind" && events.filter(x => x === operation).length < 3)
            return { error: events.filter(x => x === operation).length < 2 ? "managed_registration_not_safe" : "managed_canonical_unavailable" };
          return { action: operation, commitment, targetDigest: hashJson({ accountId: base.accountId, prefix, profileHash: id,
            packageDir: fixed.packageDir, bindingDigest: hashJson(files.binding), operation }) };
        }
        if (operation === "collector") {
          // Exercise the stock child with a disposable issuer instead of the live custody reader.
          const key = join(dir, "disposable.der");
          await writeFile(key, service.der, { flag: "wx", mode: 0o600 });
          const invoke = (argv: string[]) => finished(process.execPath, [join(repo, "harness/launch-break-rules.ts"), "collector", ...argv]);
          const argv = [...args.slice(args.indexOf("--trust")), "--key", key];
          const changed = await read(get("input"));
          const services = join(dir, "other-services.json"), bad = join(dir, "other-plan.json");
          changed.pins.services = { path: services, sha256: await save(services, { recognition: config.policies.recognition, communityId }) };
          const altered = argv.slice();
          altered[altered.indexOf("--input") + 1] = bad;
          altered[altered.indexOf("--input-sha256") + 1] = await save(bad, changed);
          const refused = await invoke(altered);
          assert.notEqual(refused.code, 0);
          assert.match(refused.stderr, /break_unconfirmed/);
          await assert.rejects(lstat(get("output")), { code: "ENOENT" });
          const result = await invoke(argv).finally(() => rm(key));
          assert.equal(result.code, 0, result.stderr);
          return { ok: true, command: operation, digest: JSON.parse(result.stdout).recordDigest,
            keyRemoved: true, commandProcesses: "stopped" };
        }
        const body = await read(get(operation === "registration" ? "input" : "body"));
        const record = signRecord(operation === "registration" ? buildRegistrationFromInput(body, service.trust) : body,
          service.trust, new Uint8Array(service.der));
        if (scenario === "signature") record.body.admissionReference = "changed";
        await output(operation, get("output"), record);
        if (operation === "recognition") {
          signed();
          if (scenario === "evidence-old") t.mock.timers.setTime(now + 16 * 60_000);
        }
        return { ok: true, command: operation, digest: hashJson(record), keyRemoved: true, commandProcesses: "stopped" };
      }
      if (name === "managed-registration-cli") return { ok: true, command: "verify", communityId,
        recordDigest: hashJson(await read(get("record"))) };
      if (name === "launch-digest") return { ok: true, canonicalDigest: hashJson(await read(get("file"))), draftDigest: id };
      if (name === "launch-terms") return { ok: true, termsDigest: hashJson(files.terms) };
      if (name === "launch-recognition-check") return { ok: true, recordDigest: get("record-digest") };
      if (name === "managed-install-cli") {
        const cfg = await read(get("config"));
        if (action === "package") {
          if (primary) {
            assert.deepEqual(cfg.inputs.installation, { hostPolicy, trust, hostPolicyHash: preview.binding.hostPolicyHash,
              issuerHash: preview.binding.issuerHash });
            const pair = cfg.inputs.recognition.body.collector;
            assert.equal(pair.original.body.configurationSha256, hashJson(config));
            assert.equal(pair.practice.body.configurationSha256, hashJson({ ...config, configurationRevision: 2, learningRecords: a("4") }));
          } else assert(!Object.hasOwn(cfg.inputs.recognition.body, "collector"));
          await mkdir(cfg.directory, { mode: 0o700 });
          return { action, profileHash: id,
          registrationDigest: hashJson(cfg.inputs.publishing.registrations[0]), bindingDigest: hashJson(files.binding) };
        }
        assert.equal(action, "intent");
        commitment = hashJson(cfg);
        const intent = { commitment, planDigest: hashJson(cloud), plan: cloud };
        await save(join(cfg.stateDir, "installation.json"), intent);
        return { action, commitment, planDigest: intent.planDigest };
      }
      if (name === "launch-evidence-capture") {
        // One other Worker. It is new, or deployed again, from the first or the second look at the account on.
        const added = scenario === "evidence-added" && (action === "names" || captures > 0);
        const again = scenario === "evidence-redeployed" && (action === "names" || captures > 0) || scenario === "account-changed" && looks > 0;
        if (scenario === "close-redeploys" && action === "names" && looks === 1) await redeploy;
        const early = "2026-01-01T00:00:00.000001Z", later = "2026-01-01T00:00:30.000001Z";
        const workers = [{ name: registrationWorker(site), deployed_on: redeployed ? later : early }, { name: "other", deployed_on: again ? later : early },
          { name: "never-deployed", deployed_on: null }, ...(added ? [{ name: "added", deployed_on: later }] : []),
          ...(scenario === "occupied" ? [{ name: prefix, deployed_on: null }] : [])];
        if (action === "names") {
          looks++;
          firstLook();
          return { ok: true, names: { workers: workers.map(row => row.name), queues: ["jobs"], databases: [], buckets: [] }, deployed: workers };
        }
        // The real command refuses a digest of zeros, also from the early capture.
        if (action === "inventory") bytes32((await read(get("custody"))).profileHash);
        if (action === "inventory" && ++captures === 1) {
          if (scenario === "evidence-beside") await signatures;
          if (scenario === "evidence-refused") throw Error("refused");
        }
        await save(get("output"), accountInventory(site, prefix + "-recognition", files.binding, workers, ["jobs"],
          Date.now() - (scenario === "stale" ? 901000 : 0)));
        return { ok: true, phase: "before_deploy" };
      }
      if (name === "launch-journal-values")
        return { ok: true, phase: "before_deploy", evidenceDigest: id, otherCatalogs: [] };
      assert.equal(name, "launch-deploy");
      events.push("deploy");
      deployed();
      const cfg = await read((await read(get("plan"))).config);
      const planDigest = hashJson(cloud), approval = get("approval");
      await save(join(cfg.stateDir, "bootstrap-dispatch.json"), { commitment, approval, planDigest });
      if (scenario.startsWith("deploy-") && events.filter(x => x === "deploy").length === 1) {
        stateDir = cfg.stateDir;
        if (scenario === "deploy-unbegun") await save(join(stateDir, "bootstrap-outcome.json"), {});
        if (scenario === "deploy-killed") for (const name of [".unfinished-bootstrap-outcome.json.1", "deploy-intent.json.1.2.tmp"])
          await writeFile(join(stateDir, name), "{", { mode: 0o600 });
        if (scenario === "deploy-planless") await save(join(stateDir, "deploy-intent.json"), { phase: "dispatching", marksCreation: true });
        if (scenario !== "deploy-running") throw Error("stopped");
      } else await save(join(cfg.stateDir, "deploy-intent.json"), {});
      await save(join(cfg.stateDir, "deployment-verified.json"), { profileHash: id, planDigest,
        publishingWorker: { name: prefix, bindings: scenario === "extraBinding" ? [...deployedBindings.publishing, "OTHER"] : deployedBindings.publishing, bundleSha256: scenario === "bundle" ? wrong : id },
        recognitionWorker: { name: prefix + "-recognition", bindings: primary ? [...deployedBindings.recognition, "RECOGNITION_MAILBOX"].sort()
          : scenario === "extraRuntimeBinding" ? [...deployedBindings.recognition, "ALCHEMY_UNKNOWN"].sort() : deployedBindings.recognition, bundleSha256: id } });
      if (lost || scenario === "deploy-running") throw Error("lost");
      return { action: "deploy", commitment, approval, planDigest };
    },
  };
  const run = () => setup ? runSetup(settingsFile, look, ports) : runBreak(path, pin, ports, look, lookPin, { successor: takeover });
  if (timedOut) t.mock.timers.enable({ apis: ["Date"], now });
  if (scenario === "normal") {
    const checks: string[] = [];
    const probe = (state: string) => runBreak(path, pin, { ...ports, host: async (_, action) => {
      checks.push(action);
      return { state };
    } }, look, lookPin, { checkOnly: true });
    await probe("waiting");
    await assert.rejects(probe("consumed"));
    await assert.rejects(probe("unknown"));
    foreignRegistrar = true;
    await assert.rejects(probe("waiting"), /stock_dependencies_changed/);
    foreignRegistrar = false;
    // The server answers as it should, so that only the comparison can refuse.
    const ready = { ...ports, host: async () => ({ state: "waiting" }) };
    const swapped = join(dir, "swapped.json"), swappedLook = join(dir, "swapped-look.json");
    const swappedPin = await save(swapped, { ...plan, pins: { ...pins, workers: await workersFor(!primary) } });
    await assert.rejects(runBreak(swapped, swappedPin, ready, swappedLook, await save(swappedLook, { ...first, pin: swappedPin }),
      { checkOnly: true }), /install_prebundle_entry_changed/);
    // [the changed fields, the changed file, what must be named]
    const roles = identitiesOf(files.identities), { sha256: _sha256, ...profileBody } = files.services.recognition;
    const otherProfile = { ...profileBody, origin: "https://other.example" };
    const { catalog, identities, serviceTrust, values, terms } = files, { recognition: _recognition, ...half } = values, { quotas: _quotas, ...open } = terms;
    const late: [object, Record<string, unknown>, RegExp][] = [
      [{ prefix: "pirate-other", publishingOrigin: "https://pirate-other.example" }, { services: { ...files.services, deployment: { managedOrigin: "https://pirate-other.example" } } }, /^pins\.rolePlan names another prefix, .* than the plan\.$/],
      [{ projectId: "33333333-3333-4333-8333-333333333333" }, {}, /^pins\.rolePlan names another/],
      [{ automationProject: "33333333-3333-4333-8333-333333333333" }, {}, /^pins\.rolePlan names another/],
      [{ name: "Another community" }, {}, /^name is not the community name in pins\.request\.$/],
      [{ rpcOrigin: "https://other.example" }, {}, /^rpcOrigin is not the origin of chainRpcUrl in pins\.services\.$/],
      [{ publishingOrigin: "https://" + prefix + ".other.example" }, {}, /^publishingOrigin is not deployment\.managedOrigin in pins\.services\.$/],
      [{}, { policy: { ...files.policy, noticeSha256: h("9") } }, /^pins\.policy is not the policy of the registration plan/],
      [{}, { identities: { ...identities, approval: h("9") } }, /^pins\.identities was not made from this rolePlan\.$/],
      [{}, { serviceTrust: files.inputsTrust }, /^pins\.serviceTrust is not the public key of serviceIssuer/],
      [{}, { inputsTrust: serviceTrust }, /^pins\.inputsTrust is not the public key of managedInputs/],
      [{}, { values: half }, /^pins\.values is not a file of launch-journal-values/],
      // Still empty, but not the reading that the binding names.
      [{}, { catalog: { ...catalog, reads: catalog.reads.map(row => ({ ...row, capturedAtMs: 1 })) } }, /^pins\.catalog is not the evidence that the binding names/],
      [{}, { terms: open }, /^pins\.terms is not a terms file/],
      // What the signers and the seal would refuse.
      [{ admission: "Trial of 31 December" }, {}, /^admission may hold only letters, digits/],
      [{ period: "First" }, {}, /^period must be 2 to 64 small letters/],
      [{}, { terms: { ...terms, requestCap: 101 } }, /^pins\.terms requestCap is above the most that can be signed\.$/],
      [{}, { terms: { ...terms, limits: { ...terms.limits, songs: 10_000_001 } } }, /^pins\.terms limits\.songs is above the most/],
      [{}, { terms: { ...terms, quotas: { service: 1000, community: 1001 } } }, /^pins\.terms quotas\.community is above quotas\.service\.$/],
      [{}, { values: { ...values, publishing: { ...values.publishing, restoreAnchorSha256: h("9") } } }, /^pins\.values is not a file of/],
      [{}, { values: { publishing: values.publishing, recognition: { epoch: values.publishing.epoch,
        restoreAnchorSha256: emptyStartAnchor("recognition", values.publishing.epoch) } } }, /^pins\.values is not a file of/],
      // Both name the same key, but not the one of the role plan.
      [{}, { identities: roles("serviceIssuer", { trust: { ...serviceTrust, keyId: "another" } }), serviceTrust: { ...serviceTrust, keyId: "another" } }, /^pins\.identities was not made from this rolePlan\.$/],
      [{}, { identities: roles("moderationSigner", { address: a("9") }) }, /^pins\.identities has another moderation or recognition signer/],
      [{}, { identities: roles("recognitionSigner", { address: a("9") }) }, /^pins\.identities has another moderation or recognition signer/],
      [{}, { credential: { ...files.credential, sha256: id.slice(2) } }, /^pins\.credential must have ref service-auth/],
      [{}, { others: { otherCatalogs: [{ worker: "another-recognition", projectId: files.binding.projectId, bucketId: "9" }] } }, /^pins\.others names a Worker that cannot/],
      [{}, { services: { ...files.services, managedInputsTrust: serviceTrust } }, /^pins\.services has another managedInputsTrust/],
      [{}, { services: { ...files.services, recognition: { ...otherProfile, sha256: hashJson(otherProfile) } } }, /^pins\.services has another recognition section/],
      [{}, { binding: { ...files.binding, namespace: h("9") } }, /^pins\.binding is not the catalog binding that pins\.request names\.$/],
    ];
    for (const [index, [fields, changed, expected]] of late.entries()) {
      const at = (name: string) => join(dir, "late-" + index + "-" + name + ".json"), own: Record<string, unknown> = { ...pins };
      for (const [key, value] of Object.entries(changed)) own[key] = { path: at(key), sha256: await save(at(key), value) };
      const latePin = await save(at("plan"), { ...plan, ...fields, pins: own }), said: string[] = [];
      await assert.rejects(runBreak(at("plan"), latePin, { ...ready, notice: line => { said.push(line); } }, at("look"),
        await save(at("look"), { ...first, pin: latePin }), { checkOnly: true }), /break_inputs_refused/, String(expected));
      const named = said.filter(line => !line.startsWith("Warning. "));
      assert(named.length === 1 && expected.test(named[0]!), expected + "\n" + said.join("\n"));
    }
    assert.deepEqual(checks, ["registration", "registration", "registration"]);
    assert.equal(events.length, 0);
    await assert.rejects(lstat(root), { code: "ENOENT" });
  }
  if (forbidden[scenario]) {
    if (heldRefusals[scenario]) await assert.rejects(run(), heldRefusals[scenario]);
    else await assert.rejects(run());
    assert(!events.includes(forbidden[scenario]!));
    if (heldRefusals[scenario]) {
      assert(events.includes("plan") && dropped && !events.includes("registration") && !events.includes("sign"));
      assert.equal(guards.length, 0);
    }
    if (scenario === "setup-community") assert(dropped, "a refused plan must not wait to open");
    if (scenario === "activation") assert.equal(grants.size, 2);
    // A deployment that the comparison rejects has no approval that a command would accept.
    if (["extraBinding", "extraRuntimeBinding", "bundle"].includes(scenario)) assert(events.includes("deploy") && grants.size === 0);
    if (scenario.startsWith("close-refused")) {
      assert.equal(events.includes("deploy"), scenario === "close-refused-late");
      assert(notices.some(line => line.includes("COULD NOT BE CLOSED")));
    }
    if (setup && scenario !== "setup-open") assert.equal(armed, false);
    // Named, and before the server or the registration service is asked anything.
    if (scenario === "setup-manifest") {
      assert(notices.includes("pins.tools is of another release than pins.release."), notices.join("\n"));
      assert.deepEqual(events, []);
    }
    // A run that stops while the service is open closes it on the way out.
    if (scenario === "stopped-open" || scenario === "sent-refused") assert.equal(events.at(-1), "closed");
    return;
  }
  if (/^(lost|absent)-|-tomorrow$|^left-key(-unknown)?$/.test(scenario)) {
    await assert.rejects(run());
    if (scenario === "left-key-unknown") {
      // Not as the program leaves it, so a person looks first.
      await assert.rejects(run(), { code: "break_signing_key_left" });
      assert(notices.some(line => line.includes("THE SIGNING KEY MAY STILL BE IN MEMORY")));
      assert(!events.includes("stage"));
      assert.equal((await readFile(join(keyFolder, "other"), "utf8")), "disposable");
      await rm(join(keyFolder, "other"));
    }
    if (tomorrow) {
      t.mock.timers.setTime(now + 25 * 3600000);
      look = join(dir, "look-2.json");
      lookPin = await save(look, { ...first, lookedAtMs: Date.now(), previous: lookPin, number: 2 });
    }
  }
  if (scenario === "before" || scenario === "after") {
    for (let i = 0; i < 80; i++) {
      try { await run(); break; }
      catch (error) { assert.equal((error as Error).message, "interruption"); }
    }
    assert.equal(interruptions.size, primary ? 25 : 24);
    for (const action of ["deploy", "seal", "recognition"]) assert.equal(events.filter(x => x === action).length, 1);
    assert.equal(grants.size, 4);
    assert(events.includes("attach-health"));
    return;
  }
  if (scenario === "old-look" || delayed) {
    await assert.rejects(run());
    assert.equal(events.includes("deploy"), delayed);
    assert.equal(grants.size, delayed ? 2 : 0);
    look = join(dir, "look-2.json");
    lookPin = await save(look, { ...first, lookedAtMs: Date.now(), previous: lookPin, number: 2 });
  }
  if (primary && setup) {
    const stopped = async (reason: RegExp) => {
      await assert.rejects(run(), reason);
      assert.equal(armed, false);
      assert.equal(events.filter(x => x === "plan").length, 1);
      assert(!events.includes("deploy") && !events.includes("sign"));
      await assert.rejects(lstat(join(attempt, "unused.json")), { code: "ENOENT" });
      await assert.rejects(lstat(join(work, "attempt-2")), { code: "ENOENT" });
    };
    if (scenario === "setup-primary-planned") {
      await stopped(/stopped/);
      const request = join(attempt, "request.json");
      const savedRequest = await readFile(request);
      assert.deepEqual(await read(join(origin, "preview.json")), preview);
      await stopped(/registration_work_unresolved/);
      assert.deepEqual(await readFile(request), savedRequest);
      await assert.rejects(lstat(join(attempt, "opened.json")), { code: "ENOENT" });
      assert(!events.includes("arm-service") && !events.includes("observe"));
      return;
    }
    if (scenario === "setup-primary-refused") {
      await stopped(/registration_claim_unresolved/);
      await stopped(/registration_work_unresolved/);
      assert(!events.includes("arm-service"));
      return;
    }
    if (scenario === "setup-primary-unknown") {
      await stopped(/break_unconfirmed/);
      await stopped(/registration_work_unresolved/);
      return;
    }
    if (scenario === "setup-primary-retained") {
      primaryPhase = "claim-unresolved";
      await stopped(/registration_claim_unresolved/);
      // Even an older launcher marking this opening unused cannot authorize a restart.
      await save(join(attempt, "unused.json"), { closedAtMs: Date.now() });
      const next = join(work, "attempt-2"), priorEvents = [...events];
      await assert.rejects(run(), /registration_work_unresolved/);
      await assert.rejects(lstat(next), { code: "ENOENT" });

      // The old launcher could also stop after saving approval 1's credential,
      // before writing a name or request. The first attempt still matters.
      await mkdir(join(next, "journal"), { mode: 0o700, recursive: true });
      await save(join(next, "service.json"), { deployment: completeFile.deployment, target: completeFile.target });
      await save(join(next, "credential.json"), files.credential);
      await assert.rejects(run(), /registration_work_unresolved/);
      assert.deepEqual(events, priorEvents);
      assert(!notices.some(line => line.includes("Making a new plan")));
      for (const path of [join(next, "unused.json"), join(next, "request.json"), join(work, "attempt-3")])
        await assert.rejects(lstat(path), { code: "ENOENT" });
      return;
    }
    // Removal at eleven minutes cannot exclude a request already admitted.
    await stopped(/registration_work_unresolved/);
    primaryPhase = "prepared";
    await stopped(/registration_work_unresolved/);
    assert(longest >= 11 * 60_000 && longest < 15 * 60_000);
    primaryPhase = "claim-unresolved";
    await stopped(/registration_claim_unresolved/);
    t.mock.timers.tick(16 * 60_000);
    await stopped(/registration_claim_unresolved/);
    primaryPhase = "planned";
    await stopped(/registration_work_unresolved/);
    primaryPhase = "signed";
    await run();
    assert.equal(events.filter(x => x === "collector").length, 1);
    assert(notices.some(line => line.includes("Do approval 4")));
    const before = events.slice();
    await run();
    assert.deepEqual(events, before);
    assert.equal(events.filter(x => x === "arm-service").length, 1);
    assert.equal(events.filter(x => x === "deploy").length, 1);
    return;
  }
  if (late) {
    // Nobody gives approval 2, or the network is gone for longer than the limit.
    // The service closes in time, or as soon as anything can reach it, and only
    // a new plan opens it again.
    await assert.rejects(run(), /setup_window_elapsed/);
    assert.equal(armed, false);
    const from = scenario === "setup-cut" ? 39 : 10;
    assert(longest >= from * 60_000 && longest <= (from + 2) * 60_000, "closed after " + longest);
    assert.deepEqual(guards, [13 * 60_000]);
    assert(!events.includes("sign"));
    late = false;
    await run();
    assert.equal(events.filter(x => x === "arm-service").length, 2);
    assert.equal(events.filter(x => x === "deploy").length, 1);
    assert(events.includes("attach-health"));
    return;
  }
  if (scenario === "setup-interrupted") {
    for (let i = 0; i < 4; i++) {
      await assert.rejects(run(), /interruption/);
      assert.equal(armed, false, "no stop leaves the service open");
    }
    assert.equal(interruptions.size, 4);
  }
  if (scenario === "setup-lost-opening" || scenario === "setup-no-opening") {
    await assert.rejects(run());
    assert.equal(armed, false);
    assert.equal(events.filter(x => x === "arm-service").length, 1);
  }
  if (scenario === "setup-planned") {
    await assert.rejects(run(), /stopped/);
    assert(!events.includes("arm-service"));
  }
  if (scenario === "setup-changed") {
    await assert.rejects(runSetup(settingsFile, look, { ...ports, notice(line) { if (line.startsWith("Preparing")) throw Error("stop"); } }), /stop/);
    const changed = join(dir, "changed.json");
    await save(changed, { ...settings, period: "second" });
    await assert.rejects(runSetup(changed, look, ports), /setup_settings_changed/);
    assert.equal(events.length, 0);
  }
  if (scenario === "close-lost") {
    await assert.rejects(run());
    assert(!events.includes("stage"));
  }
  if (scenario === "account-changed") {
    await assert.rejects(run());
    assert(!events.includes("deploy") && grants.size === 0);
  }
  if (lost) {
    await assert.rejects(run());
    assert.deepEqual([logins, loggingIn], [1, 0], "the early login has ended when the program stops");
    // Nothing may be prepared or sealed before the deployment is read back and compared.
    assert.equal(grants.size, 0);
    // Closing runs beside the deployment and may finish on either side of it.
    assert.equal(events.filter(x => x !== "closed").at(-1), "deploy");
  }
  const journalFile = join(root, "break.jsonl");
  /** Starts with these tools and this file. Nothing may happen, not even in the journal. */
  const refused = async (reason: RegExp, list: string, row?: Record<string, unknown>, sha256?: string) => {
    const journal = await readFile(journalFile, "utf8"), happened = events.slice(), own = takeover;
    toolsList = list;
    takeover = undefined;
    if (row) {
      const file = join(dir, "successor-" + ++takeovers + ".json"), saved = await save(file, row);
      takeover = { file, sha256: sha256 ?? saved };
    }
    await assert.rejects(run(), reason);
    takeover = own;
    assert.equal(await readFile(journalFile, "utf8"), journal);
    assert.deepEqual(events, happened);
  };
  const firstList = tools.listSha256, repairedList = "9".repeat(64), other = "8".repeat(64);
  const reviewed = { schema: "pirate.launch-break-successor/1", plan: pin, listSha256: repairedList };
  if (successor) {
    // Without the file, everything is as before.
    await refused(/break_unconfirmed/, repairedList);
    await refused(/launch_input_digest_mismatch/, repairedList, reviewed, "0".repeat(64));
    await refused(/break_successor_for_another_plan/, repairedList, { ...reviewed, plan: other });
    await refused(/break_successor_tools_differ/, repairedList, { ...reviewed, listSha256: other });
    await refused(/break_successor_tools_differ/, firstList, reviewed);
    await refused(/break_successor_invalid/, repairedList, { ...reviewed, schema: "pirate.launch-break/1" });
    await refused(/invalid/, repairedList, { ...reviewed, pins: {} });
    // Nor for a check before opening, however right the file is.
    toolsList = repairedList;
    const file = join(dir, "successor.json");
    takeover = { file, sha256: await save(file, reviewed) };
    await assert.rejects(runBreak(path, pin, ports, look, lookPin, { checkOnly: true, successor: takeover }), /break_unconfirmed/);
  }
  if (scenario === "login-refused") {
    await assert.rejects(run(), /login/);
    const early = notices.findIndex(line => line.startsWith("The early login to the approvals in Infisical failed"));
    assert(early >= 0 && early < notices.findIndex(line => line.startsWith("Stop at approval-window-initial")), notices.join("\n"));
    // It stops after the deployment, which is kept, and before anything that needs an approval.
    assert.equal(events.filter(x => x === "deploy").length, 1);
    assert(events.includes("closed") && !events.includes("seal") && !events.includes("stage"));
    assert.equal(grants.size, 0);
    repaired = true;
  }
  const again = ["deploy-unbegun", "deploy-killed", "deploy-planless", "deploy-late"].includes(scenario), running = scenario === "deploy-running";
  if (again) {
    await assert.rejects(run());
    assert.equal(grants.size, 0);
  }
  if (running) {
    await assert.rejects(run());
    // The deployment still holds the folder when the same command starts, and has saved nothing yet.
    const verified = join(stateDir, "deployment-verified.json"), receipt = await read(verified);
    await rm(verified);
    const holder = spawn("/usr/bin/flock", [stateDir, "-c", "echo held; read line"], { stdio: ["pipe", "pipe", "inherit"] });
    await new Promise(done => holder.stdout.once("data", done));
    await assert.rejects(run(), /managed_deploy_locked/);
    assert.equal(events.filter(x => x === "deploy").length, 1);
    await save(join(stateDir, "deploy-intent.json"), { phase: "dispatching", marksCreation: true });
    await save(join(stateDir, "creation-began.json"), {});
    await save(verified, receipt);
    holder.stdin.end("\n");
    await new Promise(done => holder.once("exit", done));
  }
  await run();
  if (scenario === "login-once") assert.equal(notices.filter(line => line.startsWith("The early login")).length, 1);
  if (again) assert(captures === 2 && notices.some(line => line.includes("stopped before it created anything")));
  // The key left within the limit, although the result came an hour later.
  if (sent) assert(longest <= 12 * 60_000 && Date.now() - now >= 60 * 60_000 && !armed, "closed after " + longest);
  if (scenario === "setup-sent") assert(longest < 60_000);
  await assert.rejects(lstat(keyFolder), { code: "ENOENT" });
  if (scenario.startsWith("left-key")) assert(notices.some(line => line.includes("It is removed now")));
  const before = events.slice();
  await run();
  assert.deepEqual(events, before);
  if (successor) {
    // The use is one line of the chain, right after the step that stopped.
    const lines = (await readFile(journalFile, "utf8")).trimEnd().split("\n"), rows = lines.map(line => JSON.parse(line));
    const uses = rows.filter(row => row.name === "successor-tools"), at = rows.indexOf(uses[0]);
    assert.equal(uses.length, 1);
    assert.deepEqual(uses[0], { name: "successor-tools", phase: "use", digest: hashJson(reviewed).slice(2), previous: hash(lines[at - 1]!) });
    assert.deepEqual([rows[at - 1].name, rows[at - 1].phase, rows[at + 1].previous], ["inventory-to-dispatch", "recover", hash(lines[at]!)]);
    // Neither a second file, nor the first tools, nor the same tools without the file.
    await refused(/break_successor_changed/, other, { ...reviewed, listSha256: other });
    await refused(/break_successor_required/, firstList);
    await refused(/break_successor_required/, repairedList);
    assert.equal(events.filter(x => x === "deploy").length, 1);
  }
  assert.equal(exports, ["close-slow", "close-redeploys"].includes(scenario) ? 1 : 2);
  if (scenario === "normal" || scenario.startsWith("evidence-")) assert.equal(captures, /refused|old|added|redeployed/.test(scenario) ? 2 : 1);
  assert.equal(pastes, scenario === "paste-next-day" ? 2 : scenario === "paste-tomorrow" ? 3 : 0);
  // A finished seal asks for no new approval. An unfinished one gets both.
  for (const part of ["INIT", "SEAL"]) assert.equal(versions.get("MANAGED_ACCESS_APPROVAL_" + part) ?? 1,
    ["seal-tomorrow", "paste-tomorrow"].includes(scenario) ? 2 : 1);
  assert.equal(grants.size, lost || running ? 5 : 4);
  assert(events.indexOf("closed") < events.indexOf("stage"));
  assert.equal(events.filter(x => x === "seal").length, resealed ? 2 : 1);
  assert.equal(events.filter(x => x === "closed").length,
    scenario === "setup-interrupted" || scenario === "setup-lost-opening" ? 2 : 1);
  if (scenario === "setup-planned") {
    assert.equal(events.filter(x => x === "plan").length, 2);
    await lstat(join(work, "attempt-1", "unused.json"));
    await lstat(join(work, "attempt-2", "opened.json"));
  }
  if (setup) assert(opened > 0 && !armed && guards.length === events.filter(x => x === "arm-service").length + (scenario === "setup-interrupted" ? 1 : 0));
  if (scenario === "close-slow") assert(events.indexOf("deploy") < events.indexOf("closed"));
  if (scenario === "close-redeploys") assert.deepEqual([captures, looks, events.filter(x => x === "deploy").length], [1, 2, 1]);
  if (scenario === "close-slow" || scenario === "close-lost" || scenario === "close-redeploys" || setup && !["setup", "setup-changed", "setup-outage", "setup-sent-soon"].includes(scenario)) return;
  // Also when it was already sent: the inclusion is read first, so closing runs beside the next steps.
  assert.deepEqual(events.filter(x => ["disarm", "observe-inclusion", "registration", "recognition", "deploy",
    "recover", "seal", "stage", "receipt", "activation", "attach-health"].includes(x)),
    ["registration", "observe-inclusion", "disarm", "observe-inclusion", "registration", ...(scenario === "absent-registration" ? ["registration"] : []),
      "recognition", ...(scenario === "absent-recognition" ? ["recognition"] : []), "deploy", ...(again ? ["deploy"] : []), ...(lost || running ? ["recover"] : []),
      ...(resealed ? ["seal"] : []), "seal", "stage", "receipt", "receipt", "activation", ...(scenario === "lost-attach" ? ["attach-health"] : scenario === "safe-behind" ? ["attach-health", "attach-health"] : []), "attach-health"]);
  if (scenario === "safe-behind")
    assert.equal(notices.filter(line => line.includes("goes on by itself")).length, 1, "the wait is named once");
});

test("a failed check says why, and says not to open registration", async t => {
  const dir = await mkdtemp(join(tmpdir(), "launch-break-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const plan = join(dir, "plan.json");
  await writeFile(plan, saved({}), { mode: 0o600 });
  const result = await finished(process.execPath, [join(repo, "harness/launch-break.ts"), "--check", plan, "0".repeat(64), plan, "0".repeat(64)]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /^Check failed: launch_input_digest_mismatch\. Do not arm\./m);
});
