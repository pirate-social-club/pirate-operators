import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { installationReadbackMessage, installationReadbackTypedData } from "../../packages/community/web2-installation-readback.ts";
import { canonicalProfile, profileDigest } from "../../deploy/linux/profile-canonical.ts";
import { chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { request } from "node:https";
import { execFile, fork } from "node:child_process";
import { promisify } from "node:util";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { signRecord } from "../../deploy/linux/installed-records.ts";
import { sharedLeaf } from "./shared-ingress.ts";

assert.deepEqual((await readFile("/proc/net/dev", "utf8")).trim().split("\n").slice(2).map(line => line.split(":")[0].trim()), ["lo"]);
function signer(keyId: string) {
  const pair = generateKeyPairSync("ed25519");
  const trust = { keyId, spki: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64") };
  return { trust, sign: (body: object) => signRecord(body, trust, pair.privateKey.export({ type: "pkcs8", format: "der" })) };
}
const first = signer("current"), next = signer("successor"), other = signer("current");
// Substitute only the two public constants in this disposable process.
registerHooks({ resolve(name, context, resolve) {
  if (name.endsWith("/primary-registrar.ts")) return { shortCircuit: true,
    url: "data:text/javascript," + encodeURIComponent("export const primaryRegistrarKeys = " + JSON.stringify([first.trust, next.trust])) };
  return resolve(name, context);
} });
const { primaryAdmission, acceptPrimaryApproval } = await import("../../deploy/linux/primary-admission.ts");
const { primaryReadback, startPublicIngress, publicIngressFrom, inspectCommunityIngress } = await import("../../deploy/linux/public-ingress.ts");
const { ingressFixture } = await import("./linux-web2-installation.ts");
const { hostedOriginFixture, roles } = await import("./web2-hosted-origin.ts");
const cleanup: (() => Promise<void>)[] = [];
const f = await ingressFixture();
const results: string[] = [];
try {
  const hostname = "upstream.test", origin = "https://" + hostname;
  const entrance = await sharedLeaf(f.root, "DNS:" + hostname, hostname);
  const ca = await readFile(entrance.tlsCertFile);
  const placement = { ipv4: "192.0.2.10", ipv6: null, hostFingerprint: "1".repeat(64) };
  const config = join(f.root, "config"), wizard = join(config, "wizard");
  await mkdir(wizard, { mode: 0o700 });
  function site(change = {}, leaf = entrance) {
    return publicIngressFrom({ ...f.ingress, origin, httpPort: 80, httpsPort: 443,
      tls: { kind: "hns-primary", entrance: leaf, placement: { ...placement, ...change } } });
  }
  const p = site();
  const setup = await hostedOriginFixture({ after(fn) { cleanup.push(fn); } });
  const primaryChoice = { hostnameMode: "hns-primary" as const, hostname };
  const mode = process.argv[2];
  const failedWrite = ["return-write", "unsent-write", "archive-write", "initial-write"].includes(mode ?? "");
  const returned = failedWrite || ["return", "current", "blocked"].includes(mode ?? "");
  const interrupted = mode === "slow" || mode === "sent";
  const failedRead = mode === "read-status" || mode === "read-deferred" || mode === "read-current";
  const recovery = failedRead || returned || interrupted || ["first", "covered", "advanced", "replay-older"].includes(mode ?? "");
  const restored = ["matching", "newer", "changed", "interrupted", "delayed"].includes(mode ?? "");
  const replacement = recovery || restored || ["move", "outdated", "lost"].includes(mode ?? "");
  const registration = mode === "funded" || mode === "unfunded";
  const publisher = privateKeyToAccount(generatePrivateKey());
  const address = publisher.address.toLowerCase() as Hex;
  setup.state.funded = replacement || mode === "funded";
  const posts: { at: number; bytes: string }[] = [];
  let reply: () => Response = () => { throw Error("unexpected request"); };
  const statusTimes: number[] = [];
  let status: object | undefined, delivery: unknown;
  let offline = false;
  let pauseStatus: (() => Promise<void>) | undefined;
  const transport: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === "/prepare") return setup.inputs.transport!(url, init);
    const { enrollmentId } = JSON.parse(String(init?.body));
    if (path === "/readiness")
      return Response.json({ schema: "pirate.hosted-enrollment-readiness/1", enrollmentId, registration: "open" });
    if (path === "/primary-recheck") {
      posts.push({ at: Date.now(), bytes: String(init?.body) });
      assert.equal(init?.method, "POST");
      return reply();
    }
    assert.equal(path, "/status");
    statusTimes.push(performance.now());
    await pauseStatus?.();
    if (offline) throw Error("status unavailable");
    return Response.json({ ...status, primaryApproval: delivery });
  };
  const inputs = { hostedOrigin: undefined, primaryChoice, primaryIngress: p,
    ...(replacement ? { transport, settlementReadMs: failedRead ? 30000 : 75 } : {}),
    ...(registration ? { transport, settlementReadMs: 60, publisherProof: {
      ...setup.inputs.publisherProof!, selected: async () => ({ address, custodyBindingDigest: "0x" + "3".repeat(64) as Hex }),
    } } : {}) };
  const page = await setup.open(inputs);
  const saved = await page.send("identity-save", { revision: page.snapshot().revision, name: "Studio" });
  await page.send("prepare", { revision: saved.revision, ...roles, ...(registration ? { publisher: address } : {}), ...primaryChoice });
  const journal = await setup.read();
  assert.equal(journal.request.origin, origin);
  assert.deepEqual([setup.attempts.length, setup.pins.length, setup.preparations.length], [0, 1, 1]);
  const reopened = await setup.open(inputs);
  assert.equal(reopened.snapshot().primaryApproval, "hns_primary_approval_missing");
  await reopened.settled();
  results.push("prepared");

  const { communityId, installationId } = journal.plan.config;
  const ids = { communityId, installationId, enrollmentId: journal.prepared.enrollmentId };
  const challenge = "/.well-known/pirate-community.json?enrollmentId=" + ids.enrollmentId + "&communityId=" +
    communityId + "&installationId=" + installationId + "&nonce=0x" + randomBytes(32).toString("hex");
  const body = { schema: "pirate.hns-primary-approval/1", origin, ...ids, ...placement,
    spkiSha256: entrance.allowedSpkiSha256[0], issuedAt: 1700000000, sequence: 4 };
  const good = first.sign(body);
  const read = (path: string, host = hostname, method = "GET") => new Promise<number>((resolve, reject) => {
    request({ hostname: "127.0.0.1", port: 443, localAddress: "127.0.0.2", method, path, servername: hostname, ca,
      headers: { Host: host }, agent: false, signal: AbortSignal.timeout(3000) }, res => {
      res.resume();
      res.once("end", () => resolve(res.statusCode!));
    }).once("error", reject).end();
  });
  let holdListener = false, failedReads = 0;
  let members: "closed" | "wrong" | "open" = "open";
  f.setApplicationHandler((req, res) => {
    if (req.url === "/api/public/community" && members !== "open") {
      if (members === "closed") res.writeHead(503).end();
      else res.end(JSON.stringify({ communityId: "0x" + "f".repeat(64) }));
      return;
    }
    if (holdListener && req.url === "/.well-known/pirate-client.json") {
      failedReads++;
      res.writeHead(503).end();
      return;
    }
    if (req.url === "/health") {
      res.end(JSON.stringify({ schema: "pirate.community-application/1", infrastructure: "provisioned", signIn: "available" }));
      return;
    }
    if (mode === "upgrade" && req.url === "/api/feed") {
      res.end(JSON.stringify({ schema: "pirate.community-feed/1", communityId, posts: [] }));
      return;
    }
    if (mode === "upgrade" && req.url === "/api/public/community") {
      res.end(JSON.stringify({ communityId, name: "Studio", posts: [] }));
      return;
    }
    res.end(JSON.stringify(req.url === "/.well-known/pirate-client.json"
      ? { schema: "pirate.community-client-config/1", communityId, canonicalOrigin: origin } : { communityId }));
  });
  const launch = (ingress = p, closing?: () => void) => startPublicIngress(ingress, f.lease, () => f.lease.assertHeld(),
    communityId, { kind: "client", identity: ids }, undefined, closing);
  const opened = async () => {
    for (let i = 0; i < 80; i++) {
      if (await read("/") === 200) return;
      await delay(100);
    }
    assert.fail("still closed after durable approval");
  };
  if (mode === "phone-watch") {
    const { watchUpload } = await import("./phone-watcher.ts");
    const pageOrigin = "https://site.eth";
    const phone = { ipv4: placement.ipv4, publicKey: "A".repeat(43), revision: 2, origins: [pageOrigin] };
    await writeFile(join(f.root, "server.crt"), await readFile(p.upstreamCaFile), { mode: 0o600 });
    const site = publicIngressFrom({ ...p, phone });
    const edge = await launch(site);
    let sequence = 4;
    try {
      await watchUpload(f, communityId, pageOrigin, async () => {
        await acceptPrimaryApproval(site, ids, first.sign({ ...body, sequence: sequence++ }));
        await opened();
      }, () => rm(join(wizard, "primary-approval.json")), () => read("/"));
      results.push("closed", "cancelled", "reopened");
    } finally { await edge.stop(); }
  } else if (mode === "retry-clock") {
    const { openPrimaryRecheck } = await import("../../apps/community-wizard/server/web2-primary-recheck.ts");
    const { createHostedEnrollmentClient } = await import("../../packages/community-setup/hosted-enrollment-client.ts");
    const epoch = setup.state.now * 1000;
    let elapsed = 0;
    const originalNow = Date.now;
    Date.now = () => epoch + elapsed;
    const unexpected = async () => assert.fail("unexpected delivery callback");
    const client = createHostedEnrollmentClient(setup.inputs.policy, transport, undefined, unexpected);
    const open = (site = p) => openPrimaryRecheck(site, journal, ids, 4, () => setup.state.now);
    const ready = async (site = p) => {
      const queue = await open(site);
      await queue.mismatch(4, true);
      await queue.submit({ nonce: queue.view().challenge!.message.nonce, controllerSignature: "0x1234" });
      await queue.mismatch(4, true);
      await queue.prepareDispatch();
      return queue;
    };
    const savedTime = async () => JSON.parse(await readFile(join(wizard, "primary-recheck.json"), "utf8")).retryAt;
    try {
      let queue = await ready();
      const deliver = () => queue.deliver(client, unexpected, unexpected);
      reply = () => Response.json({ error: "hns_primary_check_unavailable" },
        { status: 503, headers: { "Retry-After": elapsed === 120000 ? "180" : "120" } });
      await chmod(wizard, 0o500);
      try {
        await assert.rejects(deliver(), { code: "EACCES" });
        results.push("unsaved " + await savedTime(), "delay " + queue.delay());
      } finally { await chmod(wizard, 0o700); }

      const second = join(config, "second");
      await mkdir(join(second, "wizard"), { recursive: true, mode: 0o700 });
      const independent = await ready({ ...p, configurationFile: join(second, "config.json") });
      await independent.deliver(client, unexpected, unexpected);
      assert.equal(posts.length, 2);
      assert.notEqual(posts[0]!.bytes, posts[1]!.bytes);
      assert.equal(independent.delay(), 120000);
      results.push("independent " + (posts.length - 1));
      for (elapsed of [30000, 119999, 120000, 299999, 300000]) {
        await deliver();
        const attempts = posts.filter(post => post.bytes === posts[0]!.bytes).length;
        assert.equal(attempts, posts.length - 1);
        results.push(elapsed + " posts " + attempts + (elapsed === 30000 ? " saved " + (await savedTime() - epoch) : ""));
        if (elapsed === 120000) {
          await deliver();
          assert.equal(posts.length, attempts + 1);
          queue = await open();
          results.push("reopened " + queue.delay());
        }
      }
    } finally { Date.now = originalNow; }
  } else if (replacement) {
    const { createWizardServer } = await import("../../apps/community-wizard/server/http.ts");
    const tx = "0x" + "5".repeat(64);
    status = { schema: "pirate.hosted-enrollment-status/1", ...ids, profile: journal.plan.profile,
      configurationUri: journal.plan.uri, operations: [{ kind: "registration", state: "consumed", transactionHash: tx,
        receipt: { blockNumber: "10", blockHash: tx, transactionHash: tx } }] };
    const authorized = await page.send("authorize", { revision: page.snapshot().revision, signature: "0x01" });
    const initial = await page.send("registration-status", { revision: authorized.revision });
    assert(!Object.hasOwn(initial, "primaryRecheck"));
    await page.settled();
    const prior = { ipv4: "192.0.2.14", hostFingerprint: "2".repeat(64) };
    const original = first.sign({ ...body, ...prior });
    const newer = next.sign({ ...body, ...prior, sequence: 7 });
    const current = next.sign({ ...body, sequence: 7 });
    const queuePath = join(wizard, "primary-recheck.json");
    let installationApprovals = 0, replacementApprovals = 0;
    const prompts = new Set<string>();
    const planId = "web2-" + ids.enrollmentId.slice(2);
    const install = async (web2: typeof page) => {
      const plan = await web2.send("installation-prepare", { revision: web2.snapshot().revision });
      assert(plan.installationChallenge && !plan.installationApproved);
      const installed = await web2.send("install", { revision: plan.revision, planId,
        planDigest: plan.installPlan!.planDigest, approved: true, installationSignature: "0x02" });
      assert.equal(installed.observation?.state, "running");
    };
    const installPort: typeof setup.inputs.installation = {
      ...setup.inputs.installation!,
      async prepare() {
        const c = journal.plan.config;
        return { planId, installationId: "test-host", planDigest: "d".repeat(64),
          binding: { generation: 1, planId, durableScope: "1".repeat(64), hostFingerprint: placement.hostFingerprint,
            releaseArtifactDigest: ("0x" + "2".repeat(64)) as Hex, releaseSourceDigest: ("0x" + "3".repeat(64)) as Hex,
            targetDigest: "4".repeat(64) },
          summary: { communityId, origin, name: c.app.label, controller: c.controller, publisher: c.publisher,
            registrationTransaction: tx as Hex, verifiedListing: false, namesEnabled: false, learningEnabled: false, danceEnabled: false } };
      },
      async checkRegisteredApproval(_, commitment) {
        assert.equal(commitment.controllerSignature, "0x02");
        installationApprovals++;
      },
      async apply(selection) {
        assert((await setup.read()).installationCommitment);
        return { ...selection, installationId: "test-host", state: "running" };
      },
    };
    const options = { ...inputs, returned, installation: installPort };
    if (mode !== "first") await acceptPrimaryApproval(site(prior), ids, original);
    delivery = mode === "first" ? undefined : original;
    if (returned) {
      const { returnedJournal } = await import("../../deploy/linux/community-return-files.ts");
      const restoredJournal = returnedJournal(await readFile(setup.journal, "utf8"));
      await writeFile(setup.journal, JSON.stringify(restoredJournal) + "\n");
    }
    if (returned && mode !== "initial-write") {
      if (mode === "blocked") await chmod(wizard, 0o500);
      for (const value of [mode === "current" ? current : mode === "blocked" || failedWrite ? original : newer,
        next.sign({ ...body, ...prior, ipv4: "invalid", sequence: 9 }),
        other.sign({ ...body, ...prior, sequence: 10 }), first.sign({ ...body, ...prior, sequence: 11,
          installationId: "0x" + "a".repeat(64) }), { ...body, ...prior, sequence: 12 }]) {
        delivery = value;
        const before = statusTimes.length;
        const pre = await setup.open(options);
        assert(pre.snapshot().returned && !pre.snapshot().observation);
        for (let i = 0; i < 100 && statusTimes.length === before && mode !== "current"; i++) await delay(10);
        if (mode === "current") {
          for (let i = 0; i < 100 && await primaryAdmission(p, ids); i++) await delay(10);
          assert.equal(await primaryAdmission(p, ids), null);
        } else assert(statusTimes.length > before);
        await pre.settled();
        assert.equal(pre.snapshot().primaryRecheck, undefined, "installation must come first");
        if (mode !== "return") break;
      }
      delivery = original;
    }
    if (mode === "first" || (returned && mode !== "return-write" && mode !== "initial-write")) {
      const startup = await setup.open(options);
      await install(startup);
      await startup.settled();
      assert.equal(installationApprovals, 1);
      if (mode === "first") delivery = first.sign({ ...body, sequence: 1 });
      if (mode === "first" || mode === "current") members = "closed";
    }
    if (mode === "matching") delivery = current;
    if (mode === "newer" || mode === "interrupted") delivery = newer;
    let interruptedRequest: object | undefined;
    if (interrupted) {
      const child = fork(join(import.meta.dirname, "primary-interrupt.ts"), { serialization: "advanced" });
      const { policy, deployment, configuration, hostInstallationId, notice } = setup.inputs;
      try {
        const messages: any[] = [];
        child.on("message", value => messages.push(value));
        child.send({ mode, trust: [first.trust, next.trust], directory: setup.directory,
          status: { ...status, primaryApproval: original }, now: setup.state.now,
          settings: { policy, deployment, configuration, hostInstallationId, notice, primaryChoice, primaryIngress: p } });
        for (let i = 0; i < 300 && messages.length < 2 && child.exitCode === null; i++) await delay(25);
        assert.equal(messages.length, 2);
        const [{ prompt }, event] = messages;
        assert.equal(prompt.previousSequence, "4");
        prompts.add(prompt.nonce);
        replacementApprovals++;
        interruptedRequest = { schema: "pirate.hns-primary-recheck/1", message: prompt, controllerSignature: "0x1234" };
        assert.equal(event.path, mode === "slow" ? "/status" : "/primary-recheck");
        if (mode === "slow") await delay(30100);
        else posts.push({ at: Date.now(), bytes: event.bytes });
        assert.deepEqual(JSON.parse(await readFile(queuePath, "utf8")).request, interruptedRequest);
        assert.equal(messages.length, 2);
      } finally {
        if (child.exitCode === null) { child.kill("SIGKILL"); await once(child, "exit"); }
      }
      assert.deepEqual(JSON.parse(await readFile(queuePath, "utf8")).request, interruptedRequest);
      delivery = mode === "sent" ? newer : original;
      reply = () => Response.json({ schema: "pirate.hns-primary-recheck-result/1",
        enrollmentId: ids.enrollmentId, primaryApproval: next.sign({ ...body, sequence: 5 }) });
    }
    const listener = await launch();
    holdListener = mode === "delayed";
    const mount = async () => {
      const web2 = await setup.open(options);
      const server = createWizardServer(undefined, "", { infisical: false, cloudflare: false },
        { web2, authorizeWeb2: async req => { assert.equal(req.headers.cookie, "fixture=paired"); } });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
      const headers = { cookie: "fixture=paired", origin: base, "content-type": "application/json" };
      const state = async () => {
        const snapshot: any = await (await fetch(base + "/api/web2/state", { headers })).json();
        const challenge = snapshot.view.primaryRecheck?.challenge;
        if (challenge) prompts.add(challenge.message.nonce);
        return snapshot;
      };
      const submit = async (snapshot: any, fields: object) => fetch(base + "/api/web2/primary-recheck", {
        method: "POST", headers: { ...headers, "x-wizard-token": snapshot.csrf },
        body: JSON.stringify({ revision: snapshot.view.revision, ...fields }),
      });
      return { web2, state, submit, async close() {
        await new Promise<void>(resolve => server.close(() => resolve()));
        await web2.settled();
      } };
    };
    // A saved 7 can be lost if a read error looks like an absent queue.
    // Hold background polling off while the paired page drives each read.
    if (failedRead) {
      delivery = newer;
      const pre = await setup.open(options);
      await pre.send("registration-status", { revision: pre.snapshot().revision });
      await pre.settled();
      assert.equal(JSON.parse(await readFile(queuePath, "utf8")).sequence, 7);
      await chmod(queuePath, 0);
      await assert.rejects(readFile(queuePath), { code: "EACCES" });
      if (mode !== "read-status") await chmod(wizard, 0o500);
      delivery = mode === "read-current" ? current : next.sign({ ...body, sequence: 5 });
    }
    const beforeMount = statusTimes.length;
    if (mode === "initial-write") {
      await chmod(wizard, 0o500);
      delivery = newer;
    }
    let ui = await mount();
    const waitFor = async (state: string) => {
      for (let i = 0; i < 250; ++i) {
        const snapshot = await ui.state();
        if (snapshot.view.primaryRecheck?.state === state) return snapshot;
        await delay(30);
      }
      assert.fail("missing replacement state " + state);
    };
    try {
      if (members === "closed") assert.equal(await read("/api/public/community"), 503);
      else if (!interrupted) assert.equal(await read("/"), 503);
      if (!restored && !recovery) {
        assert.equal((await ui.state()).view.primaryRecheck?.state, "required");
        await ui.close();
        ui = await mount();
      }
      results.push("closed");
      const request = async (state: string, previous: number) => {
        const snapshot = await waitFor(state);
        const { challenge, ipv4 } = snapshot.view.primaryRecheck;
        assert.equal(ipv4, placement.ipv4);
        const { nonce } = challenge.message;
        assert.match(nonce, /^0x[0-9a-f]{64}$/);
        assert.deepEqual(challenge, {
          domain: { name: "Pirate Handshake Primary", version: "1", chainId: 6343,
            verifyingContract: journal.plan.profile.directory },
          primaryType: "PrimaryRecheck",
          types: { PrimaryRecheck: ["origin:string", "communityId:bytes32", "installationId:bytes32",
            "enrollmentId:bytes32", "hostFingerprint:bytes32", "previousSequence:uint64", "nonce:bytes32",
            "validUntil:uint64"].map(field => { const [name, type] = field.split(":"); return { name, type }; }) },
          message: { origin, ...ids, hostFingerprint: "0x" + placement.hostFingerprint,
            previousSequence: String(previous), nonce, validUntil: String(setup.state.now + 30 * 86400) },
        });
        const signed = { nonce, controllerSignature: "0x1234" };
        assert(!(await ui.submit(snapshot, { ...signed, ipv4: prior.ipv4 })).ok);
        assert(!(await ui.submit(snapshot, { ...signed, nonce: "0x" + "a".repeat(64) })).ok);
        replacementApprovals++;
        const response = await ui.submit(snapshot, signed);
        assert.equal(response.status, 200);
        assert(!(await response.text()).includes(signed.controllerSignature));
        return { schema: "pirate.hns-primary-recheck/1", message: challenge.message,
          controllerSignature: signed.controllerSignature };
      };
      const refuse = (error: string, status = 409, extra = {}) => Response.json({ error, ...extra },
        { status, headers: { "Retry-After": "2" } });
      const success = (sequence: number) => Response.json({ schema: "pirate.hns-primary-recheck-result/1",
        enrollmentId: ids.enrollmentId, primaryApproval: next.sign({ ...body, sequence }) });
      if (failedRead) {
        const statusRead = () => ui.web2.send("registration-status", { revision: ui.web2.snapshot().revision });
        assert.equal(ui.web2.snapshot().primaryApproval, "hns_primary_approval_unreadable");
        const waiting = await statusRead();
        assert.equal(statusTimes.length, beforeMount + 1);
        assert.equal(waiting.primaryReady, false);
        assert.equal(waiting.primaryRecheck, undefined);
        delivery = undefined;
        await chmod(wizard, 0o700);
        // A delayed write must still wait for a readable queue.
        assert.equal((await ui.state()).view.primaryReady, false);
        assert.equal(await read("/"), 503);
        assert.equal(await readFile(join(wizard, "primary-approval.json"), "utf8"), canonicalProfile(original) + "\n");
        assert(!(await readdir(wizard)).some(name => /^primary-approval-[57][.]/.test(name)));
        await chmod(queuePath, 0o600);
        const saved = await readFile(queuePath, "utf8");
        const recovered = (await ui.state()).view;
        let accepted = recovered;
        if (mode !== "read-current") {
          assert.equal(recovered.primaryReady, false);
          assert.equal(recovered.primaryRecheck.state, "checking");
          assert.equal(await readFile(queuePath, "utf8"), saved);
          assert.equal(await read("/"), 503);
          delivery = newer;
          const latest = await statusRead();
          assert.equal(latest.primaryRecheck?.challenge?.message.previousSequence, "7");
          delivery = current;
          accepted = await statusRead();
        }
        // Storage must recover immediately. The listener independently
        // checks the saved record on its next tick before admitting members.
        assert.equal(await primaryAdmission(p, ids, true), null);
        assert.equal(await readFile(join(wizard, "primary-approval-7.json"), "utf8"), canonicalProfile(current) + "\n");
        if (!accepted.primaryReady) assert.equal(accepted.primaryRecheck.state, "opening");
        await opened();
        assert.equal((await ui.state()).view.primaryReady, true);
        if (mode === "read-current") assert.equal(statusTimes.length, beforeMount + 1, "recover the one current reply locally");
        await assert.rejects(readFile(queuePath), { code: "ENOENT" });
        assert.deepEqual((await readdir(wizard)).filter(name => /^primary-approval-\d+[.]/.test(name)).sort(),
          ["primary-approval-4.done", "primary-approval-4.json", "primary-approval-7.done", "primary-approval-7.json"]);
      } else if (failedWrite) {
        const queue = async () => JSON.parse(await readFile(queuePath, "utf8"));
        const running = mode === "unsent-write" || mode === "archive-write";
        assert.equal(ui.web2.snapshot().observation?.state, running ? "running" : undefined);
        if (mode === "initial-write") {
          // A second read proves that the first status finished in this same Wizard.
          for (let i = 0; i < 200 && statusTimes.length < beforeMount + 2; i++) await delay(20);
          assert(statusTimes.length >= beforeMount + 2);
          await assert.rejects(readFile(queuePath), { code: "ENOENT" });
          assert.equal(ui.web2.snapshot().primaryReady, false);
        } else {
          assert.equal((await queue()).sequence, 4);
          assert.equal((await queue()).request, null);
          if (running) {
            const initial = await waitFor("required");
            const { nonce, previousSequence } = initial.view.primaryRecheck.challenge.message;
            assert.equal(previousSequence, "4");
            pauseStatus = async () => {
              if ((await queue()).state !== "unsent") return;
              await chmod(wizard, 0o500);
              delivery = mode === "archive-write" ? current : newer;
            };
            replacementApprovals++;
            await ui.submit(initial, { nonce, controllerSignature: "0x1234" });
          } else {
            await chmod(wizard, 0o500);
            delivery = newer;
          }
          for (let i = 0; i < 200 && ui.web2.snapshot().primaryApproval !== "hns_primary_approval_damaged"; i++) await delay(20);
          assert.equal(ui.web2.snapshot().primaryApproval, "hns_primary_approval_damaged");
          const unchanged = await queue();
          assert.equal(unchanged.sequence, 4);
          assert.equal(unchanged.state, running ? "unsent" : "required");
          assert.equal(unchanged.request?.message.previousSequence, running ? "4" : undefined);
          assert.equal(posts.length, 0);
          assert.equal(prompts.size, running ? 1 : 0);
          if (!running) assert.equal(ui.web2.snapshot().primaryRecheck, undefined);
          if (mode === "archive-write") {
            assert(!(await readdir(wizard)).some(name => name.includes("primary-approval-7.")));
            assert.equal(await readFile(join(wizard, "primary-approval.json"), "utf8"), canonicalProfile(original) + "\n");
            assert.equal(await read("/api/public/community"), 503);
          }
        }

        // Restore writes in the same process. Only stale 4 is available
        // until the Wizard has persisted 7 and restarted on that file.
        pauseStatus = undefined;
        delivery = original;
        await chmod(wizard, 0o700);
        const before = statusTimes.length;
        if (!running) await install(ui.web2);
        assert.equal(installationApprovals, 1);
        reply = () => refuse("hns_primary_check_unavailable", 503);
        if (mode === "archive-write") {
          await ui.web2.send("registration-status", { revision: ui.web2.snapshot().revision });
          assert(statusTimes.length > before);
          for (let i = 0; i < 200 && !posts.length && await primaryAdmission(p, ids); i++) {
            await ui.state();
            await delay(20);
          }
          assert.equal(posts.length, 0, "no first POST after matching 7");
          assert.equal(prompts.size, 1);
          assert.equal(await readFile(join(wizard, "primary-approval-7.json"), "utf8"), canonicalProfile(current) + "\n");
        } else {
          for (let i = 0; i < 200; i++) {
            const view = (await ui.state()).view;
            if (posts.length || view.primaryRecheck?.challenge || view.primaryApproval === "hns_primary_approval_older") break;
            await delay(20);
          }
          assert(statusTimes.length > before);
          assert.equal(prompts.size, running ? 1 : 0, "no new prompt for stale 4");
          assert.equal(posts.length, 0, "no first POST for stale 4");
          const recovered = await queue();
          assert.equal(recovered.sequence, 7);
          assert.equal(recovered.request, null);
          await ui.close();
          ui = await mount();
          assert.equal((await ui.state()).view.primaryRecheck.state, "checking");
          assert.equal(prompts.size, running ? 1 : 0);
          assert.equal(posts.length, 0);
          delivery = newer;
          reply = () => success(8);
          await request("required", 7);
          assert.equal(JSON.parse(posts[0]!.bytes).message.previousSequence, "7");
        }
      } else if (mode === "replay-older") {
        reply = () => refuse("hns_primary_check_unavailable", 503);
        const sent = await request("required", 4);
        await waitFor("unavailable");
        const queue = async () => JSON.parse(await readFile(queuePath, "utf8"));
        const pending = await queue();
        assert.deepEqual(pending.request, sent);
        assert(pending.retryAt >= posts[0]!.at + 2000);
        for (const value of [newer, other.sign({ ...body, sequence: 9 }),
          next.sign({ ...body, sequence: 10, enrollmentId: "0x" + "b".repeat(64) }),
          next.sign({ ...body, sequence: 11, spkiSha256: "invalid" })]) {
          delivery = value;
          await ui.web2.send("registration-status", { revision: ui.web2.snapshot().revision });
          assert.deepEqual(await queue(), { ...pending, newest: 7 });
          assert.equal((await ui.state()).view.primaryRecheck.challenge, null);
        }
        assert.equal(posts.length, 1);
        delivery = original;
        reply = () => success(5);
        await ui.close();
        ui = await mount();
        await waitFor("checking");
        assert.equal(posts.length, 2);
        assert.equal(posts[1]!.bytes, posts[0]!.bytes);
        assert(posts[1]!.at >= pending.retryAt);
        assert.equal(prompts.size, 1);
        assert.equal((await ui.state()).view.primaryReady, false);
        assert.equal(await read("/api/public/community"), 503);
        await assert.rejects(readFile(join(wizard, "primary-approval-5.json")), { code: "ENOENT" });
        delivery = newer;
        reply = () => success(8);
        await request("outdated", 7);
      } else if (mode === "return") {
        for (const problem of ["stale", "missing", "offline"]) {
          offline = problem === "offline";
          delivery = problem === "stale" ? original : undefined;
          const state = (await ui.state()).view.primaryRecheck;
          assert.equal(state?.state, "checking", problem);
          assert.equal(state.challenge, null);
          await ui.close();
          if (problem !== "offline") ui = await mount();
        }
        offline = false;
        delivery = newer;
        ui = await mount();
        reply = () => success(8);
        await request("required", 7);
      } else if (mode === "first" || mode === "current" || mode === "blocked") {
        if (mode !== "blocked") {
          for (let i = 0; i < 200 && await primaryAdmission(p, ids); i++) await delay(25);
          assert.equal(await primaryAdmission(p, ids), null);
        }
        for (let i = 0; i < 2; i++) {
          assert.equal(await read("/api/public/community"), 503);
          const view = (await ui.state()).view;
          assert.equal(view.observation.state, "running");
          assert.equal(view.primaryReady, false);
          assert(!view.primaryRecheck?.challenge);
          if (mode === "blocked") assert.equal(view.primaryApproval, "hns_primary_approval_unreadable");
          await assert.rejects(readFile(queuePath), { code: "ENOENT" });
          if (!i) { await ui.close(); ui = await mount(); }
        }
        if (mode === "blocked") {
          await chmod(wizard, 0o700);
          reply = () => success(5);
          await request("required", 4);
        } else {
          members = "wrong";
          await opened();
          assert.equal((await ui.state()).view.primaryReady, false);
          members = "open";
        }
      } else if (mode === "covered" || mode === "advanced") {
        const stale = await waitFor("required");
        const gate = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
        pauseStatus = () => { started.resolve(); return gate.promise; };
        replacementApprovals++;
        const pending = ui.submit(stale, { nonce: stale.view.primaryRecheck.challenge.message.nonce, controllerSignature: "0x1234" });
        await started.promise;
        delivery = mode === "covered" ? current : newer;
        pauseStatus = undefined;
        gate.resolve();
        const answer = await pending;
        assert.equal(answer.status, mode === "covered" ? 200 : 409);
        assert.equal(posts.length, 0);
        if (mode === "advanced") {
          reply = () => success(8);
          await request("required", 7);
        }
      } else if (interrupted) {
        await opened();
        assert.equal(posts.length, mode === "sent" ? 2 : 1);
        assert.deepEqual(JSON.parse(posts[0]!.bytes), interruptedRequest);
        assert.equal(new Set(posts.map(post => post.bytes)).size, 1);
      } else if (mode === "matching") {
        for (let i = 0; i < 200; i++) {
          const view = (await ui.state()).view;
          assert.equal(prompts.size, 0, "no prompt for a matching signed status");
          if (!view.primaryRecheck) break;
          await delay(30);
        }
      } else if (mode === "interrupted") {
        assert.equal((await waitFor("required")).view.primaryRecheck.challenge.message.previousSequence, "7");
        await ui.close();
        for (const problem of ["stale", "missing", "offline"]) {
          offline = problem === "offline";
          delivery = problem === "stale" ? first.sign({ ...body, ...prior }) : undefined;
          ui = await mount();
          const checking = (await ui.state()).view.primaryRecheck;
          assert.equal(checking?.state, "checking", problem);
          assert.equal(checking.challenge, null);
          await ui.close();
        }
        offline = false;
        delivery = next.sign({ ...body, sequence: 8 });
        ui = await mount();
      } else if (mode === "newer" || mode === "changed") {
        if (mode === "changed") {
          const stale = await waitFor("required");
          const { nonce, previousSequence } = stale.view.primaryRecheck.challenge.message;
          assert.equal(previousSequence, "4");
          delivery = newer;
          assert.equal((await ui.submit(stale, { nonce, controllerSignature: "0x1234" })).status, 409);
          assert.equal(posts.length, 0);
        }
        reply = () => success(8);
        await request("required", 7);
      } else if (mode === "delayed") {
        reply = () => success(5);
        await request("required", 4);
        for (let i = 0; i < 200 && !failedReads; i++) await delay(30);
        assert(failedReads > 0, "the listener must retry a failed identity check");
        const waiting = async () => {
          assert.equal(await primaryAdmission(p, ids), null);
          assert.equal(await read("/"), 503);
          const view = (await ui.state()).view;
          assert.equal(view.primaryRecheck?.state, "opening");
          assert.equal(view.primaryRecheck.challenge, null);
        };
        await waiting();
        await ui.close();
        ui = await mount();
        await waiting();
        holdListener = false;
      } else if (mode === "move") {
        reply = () => refuse("hns_primary_check_unavailable", 503);
        const sent = await request("required", 4);
        await waitFor("unavailable");
        await ui.close();
        assert.equal(posts.length, 1);
        assert.deepEqual(JSON.parse(posts[0]!.bytes), sent);
        reply = () => refuse("hns_primary_check_refused", 503);
        ui = await mount();
        await waitFor("refused");
        assert(posts[1]!.at - posts[0]!.at >= 1950);
        assert.equal(await read("/"), 503);
        reply = () => {
          if (posts.length === 3) throw Error("lost answer");
          return success(5);
        };
      } else {
        reply = () => refuse("hns_primary_recheck_expired");
        const expired = await request("required", 4);
        await waitFor("expired");
        reply = () => refuse("hns_primary_recheck_unauthorized");
        const renewed = await request("expired", 4);
        assert.notEqual(renewed.message.nonce, expired.message.nonce);
        await waitFor("unauthorized");
        let reads = 0;
        reply = () => {
          reads = statusTimes.length;
          delivery = next.sign({ ...body, ...(mode === "lost" ? {} : prior), sequence: 7 });
          return refuse("hns_primary_recheck_outdated", 409, { newestSequence: 7 });
        };
        await request("unauthorized", 4);
        if (mode === "outdated") {
          await waitFor("outdated");
          assert(statusTimes.length > reads);
          assert.equal(await read("/"), 503);
          reply = () => success(8);
          await request("outdated", 7);
        }
      }
      results.push("requested");
      await opened();
      assert.equal((await ui.state()).view.primaryRecheck, undefined);
      if (recovery) {
        const quiet = failedRead || mode === "first" || mode === "current";
        const count = quiet ? 0 : mode === "advanced" || mode === "unsent-write" || mode === "replay-older" ? 2 : 1;
        assert.equal(prompts.size, count);
        assert.equal(replacementApprovals, count);
        assert.equal(posts.length, quiet || mode === "covered" || mode === "archive-write" ? 0 :
          mode === "sent" ? 2 : mode === "replay-older" ? 3 : 1);
        const sequence = mode === "first" ? 1 : failedRead || mode === "current" || mode === "covered" || mode === "archive-write" ? 7 :
          failedWrite || mode === "return" || mode === "advanced" || mode === "replay-older" ? 8 : 5;
        assert.equal(JSON.parse(await readFile(join(wizard, "primary-approval.json"), "utf8")).body.sequence, sequence);
        assert.equal((await ui.state()).view.primaryReady, true);
      } else if (restored) {
        assert.equal(prompts.size, mode === "matching" ? 0 : mode === "changed" ? 2 : 1);
        assert.equal(posts.length, mode === "matching" || mode === "interrupted" ? 0 : 1);
        const revision = mode === "matching" ? 7 : mode === "delayed" ? 5 : 8;
        assert.deepEqual((await readdir(wizard)).filter(name => /^primary-approval-\d+[.]done$/.test(name)).sort(),
          ["primary-approval-4.done", "primary-approval-" + revision + ".done"]);
        assert.equal(JSON.parse(await readFile(join(wizard, "primary-approval.json"), "utf8")).body.sequence, revision);
      } else if (mode === "move") {
        assert.equal(posts.length, 4);
        assert(posts[2]!.at - posts[1]!.at >= 1950);
        assert.equal(new Set(posts.map(p => p.bytes)).size, 1);
      } else assert.equal(posts.length, mode === "lost" ? 3 : 4);
      results.push("opened");
      await ui.close();
      const before = [statusTimes.length, posts.length];
      ui = await mount();
      await delay(350);
      assert.equal((await ui.state()).view.primaryRecheck, undefined);
      assert.deepEqual([statusTimes.length, posts.length], before);
      results.push("local restart");
    } finally { await chmod(wizard, 0o700); await ui.close(); await listener.stop(); }
  } else if (registration) {
    const binding = { generation: 1, planId: "installation", durableScope: "1".repeat(64),
      releaseArtifactDigest: ("0x" + "2".repeat(64)) as Hex, releaseSourceDigest: ("0x" + "3".repeat(64)) as Hex,
      targetDigest: "4".repeat(64), hostFingerprint: placement.hostFingerprint };
    let config = journal.plan.config, registered = false;
    const installation = () => primaryReadback(p, communityId, {
      schema: "pirate.linux-web2-installation-authorization/1", enrollmentId: ids.enrollmentId,
      configurationSha256: profileDigest(config),
    }, { ...binding, configuration: config, enrollmentId: ids.enrollmentId });
    f.setApplicationHandler(async (req, res) => {
      const url = new URL(req.url!, origin);
      if (url.pathname === "/.well-known/pirate-community.json") {
        if (registered && mode === "unfunded") { res.writeHead(503).end(); return; }
        const message = installationReadbackMessage({ config, enrollmentId: ids.enrollmentId,
          nonce: url.searchParams.get("nonce") as Hex, installation: binding });
        const signature = await publisher.signTypedData(installationReadbackTypedData(config, message));
        res.end(JSON.stringify({ schema: "pirate.web2-installation-readback-response/1", configuration: config,
          proof: { schema: "pirate.web2-installation-readback/1", ...message, signature } }));
      } else if (url.pathname === "/.well-known/pirate-client.json") {
        res.end(JSON.stringify({ schema: "pirate.community-client-config/1", communityId, canonicalOrigin: origin }));
      } else res.end(JSON.stringify({ communityId }));
    });
    const listener = await startPublicIngress(p, f.lease, () => f.lease.assertHeld(), communityId, installation());
    try {
      assert.equal(await read("/"), 503);
      results.push("installed");
      const transactionHash = ("0x" + "5".repeat(64)) as Hex;
      status = { schema: "pirate.hosted-enrollment-status/1", ...ids, profile: journal.plan.profile,
        configurationUri: journal.plan.uri, operations: [{ kind: "registration", state: "consumed", transactionHash,
          receipt: { blockNumber: "10", blockHash: transactionHash, transactionHash } }] };
      delivery = first.sign({ ...body, ipv4: "192.0.2.14" });
      const authorized = await page.send("authorize", { revision: page.snapshot().revision, signature: "0x01" });
      const view = await page.send("registration-status", { revision: authorized.revision });
      assert.equal(view.enrollmentStep, "registered");
      assert.equal(view.fundingAvailable, mode === "funded");
      assert.equal(view.primaryApproval, "hns_primary_approval_mismatch");
      assert.equal((await setup.read()).enrollment.operations[0].transactionHash, transactionHash);
      registered = true;
      const proof = primaryReadback(p, communityId, { schema: "pirate.linux-web2-enrollment-evidence/1",
        transactionHash, registrationBlockHash: transactionHash });
      assert.equal(await listener.recheckPrimary(communityId, proof), false);
      if (mode === "funded") {
        config = { ...config, configurationRevision: 2, learningRecords: "0x" + "7".repeat(40) };
        assert.equal(await listener.recheckPrimary(communityId, installation()), false);
      }
      results.push("registered");
      delivery = undefined;
      const before = statusTimes.length;
      for (let i = 0; i < 200 && statusTimes.length < before + 3; ++i) await delay(20);
      assert(statusTimes.length >= before + 3, "status must repeat after settlement");
      assert(statusTimes[before + 2]! - statusTimes[before + 1]! >= 110, "slow down after unchanged replies");
      delivery = good;
      await opened();
      assert.equal(page.snapshot().primaryApproval, undefined);
      results.push("opened");
      const stopped = statusTimes.length;
      await delay(1200);
      assert.equal(statusTimes.length, stopped);
      results.push("stopped polling");
    } finally { await page.settled(); await listener.stop(); }
  } else if (mode === "upgrade") {
    const { composeHostIngress } = await import("../../deploy/linux/web2-host-compose.ts");
    const local = { serviceIP: placement.ipv4, serviceHash: "2".repeat(64), playbackHash: "3".repeat(64),
      feedOwner: "0x" + "4".repeat(40), probeReference: "5".repeat(64), probeSha256: "6".repeat(64) };
    const identities = { hostname, communityId, upstreamCaSha256: f.ingress.upstreamCaSha256,
      swarmTokenSha256: local.serviceHash, addresses: { "live-feed": local.feedOwner } } as
      import("../../deploy/linux/web2-host-keys.ts").HostIdentities;
    const compose = (privateWriter = local) => composeHostIngress({
      schema: "pirate.web2-host-facts/1", hostname, primary: entrance, serverIpv4: placement.ipv4, features: ["live"],
      paths: { state: config, caddy: f.ingress.executable }, ports: { upstream: Number(new URL(f.ingress.upstream).port) },
      playback: { privateWriter, writerHost: "writer.example", gatewayHost: "gateway.example", paidOwner: "0x" + "7".repeat(40) },
    }, identities, { identities, hostFingerprint: placement.hostFingerprint });
    await assert.rejects(compose(), /hns_primary_approval_missing/);
    await acceptPrimaryApproval(p, ids, good);
    await assert.rejects(compose({ ...local, playbackHash: local.serviceHash }), /hns_primary_live_refused/);
    const selected = await compose();
    assert.deepEqual(selected.tls, p.tls);
    assert(!Object.hasOwn(selected, "writer"));
    const listener = await launch();
    try {
      assert.equal(await read("/health"), 200);
      const facts = { installationId: "site", communityId, origin, hostnameMode: "hns-primary",
        serverIpv4: placement.ipv4, service: "/service.json", generation: 1, nextGeneration: 2,
        stateRoot: "/state", priorRoot: "/old", primaryCertificate: ca.toString("utf8"),
        primaryPlacement: { ingressSha256: profileDigest(p), records: [hostname + ". A " + placement.ipv4,
          "_443._tcp." + hostname + ". TLSA 3 1 1 " + body.spkiSha256] }, writer: null,
        names: { hns: true, ens: false, primary: { name: hostname, tlsCertSha256: entrance.tlsCertSha256,
          allowedSpkiSha256: entrance.allowedSpkiSha256 } } };
      const { stdout } = await promisify(execFile)("/usr/bin/python3", ["-I", "-B",
        join(import.meta.dirname, "primary-upgrade-health.py"), JSON.stringify(facts), entrance.tlsCertFile,
        (await sharedLeaf(f.root, "DNS:" + hostname, hostname)).tlsCertFile]);
      results.push(...JSON.parse(stdout));
      const { captureWeb2HostContinuity } = await import("../../deploy/linux/web2-host-inspect-continuity.ts");
      const snapshot = await captureWeb2HostContinuity({
        capturedAt: Date.now(), ingress: p,
        identity: { installationId: "site", communityId, canonicalOrigin: origin, generation: 2,
          durableScope: "site", activeConfigurationRevision: 1 },
        wizard: { originalPresent: true, initializedMarkerPresent: true, initializedMarkerValid: true,
          phase: "running", registrationState: "registered" },
      }, { enabled: true });
      assert.equal(snapshot.public.feed.status, "empty");
    } finally { await listener.stop(); }
  } else if (mode === "recovery") {
    const current = join(wizard, "primary-approval.json");
    await acceptPrimaryApproval(p, ids, good);
    const later = first.sign({ ...body, sequence: 5, issuedAt: 4102444800 });
    const bytes = canonicalProfile(later) + "\n";
    await writeFile(join(wizard, "primary-approval-5.json"), bytes, { mode: 0o600 });
    const pending = join(wizard, ".primary-" + randomUUID());
    await writeFile(pending, "interrupted", { mode: 0o600 });
    // The collector's admission ends with the gate, once for each closing.
    let closings = 0;
    const listener = await launch(p, () => { closings++; });
    try {
      assert.equal(await read("/"), 200);
      await assert.rejects(readFile(pending), { code: "ENOENT" });
      assert.equal(await readFile(current, "utf8"), bytes);
      results.push("recovered");
      await chmod(current, 0);
      await delay(2100);
      assert.equal(await read("/"), 200);
      await chmod(current, 0o600);
      results.push("read retried");
      assert.equal(closings, 0);
      await rm(current);
      await delay(2100);
      assert.equal(await read("/"), 503);
      assert.equal(closings, 1);
      assert.equal(await primaryAdmission(p, ids), "hns_primary_approval_missing");
      results.push("closed");
      await acceptPrimaryApproval(p, ids, later);
      await opened();
      const different = first.sign({ ...body, sequence: 5, issuedAt: 1700000001 });
      await writeFile(current, bytes.trimEnd());
      assert.equal(await primaryAdmission(p, ids), "hns_primary_approval_damaged");
      await assert.rejects(acceptPrimaryApproval(p, ids, different));
      await acceptPrimaryApproval(p, ids, later);
      assert.equal(await readFile(current, "utf8"), bytes);
      const numbered = join(wizard, "primary-approval-5.json");
      for (const damage of ["missing", "truncated"]) {
        if (damage === "missing") await rm(numbered);
        else await writeFile(numbered, bytes.slice(0, -8));
        assert(await primaryAdmission(p, ids));
        await assert.rejects(acceptPrimaryApproval(p, ids, good));
        await assert.rejects(acceptPrimaryApproval(p, ids, different));
        await acceptPrimaryApproval(p, ids, later);
        assert.equal(await readFile(numbered, "utf8"), bytes);
        assert.equal(await primaryAdmission(p, ids), null);
      }
    } finally { await listener.stop(); }
  } else {
  const edge = await launch();
  try {
    assert.equal(await read(challenge), 200);
    for (const path of ["/", "/api/feed", "/.well-known/pirate-client.json", challenge + "&extra=1",
      challenge.replace(communityId, "0x" + "a".repeat(64)), challenge.replace("nonce=", "noise="),
      challenge.replace("pirate-", "%70irate-")]) assert.equal(await read(path), 503, path);
    assert.equal(await read(challenge, hostname, "POST"), 503);
    for (const host of ["other.test", "127.0.0.1", hostname + ":444"]) assert.notEqual(await read(challenge, host), 200);
    results.push("challenge");
    for (const bad of [other.sign(body), { ...good, body: { ...body, sequence: 5 } }, ...[
      { schema: "wrong" }, { origin: "https://other.test" }, { installationId: "0x" + "b".repeat(64) },
      { enrollmentId: "0x" + "c".repeat(64) }, { communityId: "0x" + "d".repeat(64) },
      { ipv4: "192.0.2.11" }, { ipv6: "2001:db8::1" }, { hostFingerprint: "2".repeat(64) },
      { spkiSha256: "f".repeat(64) }, { sequence: 0 }, { issuedAt: -1 }, { extra: true },
    ].map(change => first.sign({ ...body, ...change }))]) await assert.rejects(acceptPrimaryApproval(p, ids, bad));
    assert.equal(await read("/"), 503);
    await acceptPrimaryApproval(p, ids, good);
    await acceptPrimaryApproval(p, ids, good);
    await opened();
    await inspectCommunityIngress(p, communityId, true);
    assert.equal(await primaryAdmission(p, ids), null);
    results.push("approved");
  } finally { await edge.stop(); }

  const current = join(wizard, "primary-approval.json"), savedBytes = await readFile(current);
  await writeFile(join(wizard, ".unfinished-primary-approval.json.cut"), "{", { mode: 0o600 });
  const resumed = await launch();
  try { assert.equal(await read("/"), 200); } finally { await resumed.stop(); }
  results.push("restart");
  await assert.rejects(acceptPrimaryApproval(p, ids, first.sign({ ...body, sequence: 3 })));
  await assert.rejects(acceptPrimaryApproval(p, ids, first.sign({ ...body, issuedAt: body.issuedAt + 1 })));
  assert.deepEqual(await readFile(current), savedBytes);
  assert.equal(await primaryAdmission(site({}, await sharedLeaf(f.root, "DNS:" + hostname, hostname)), ids),
    "hns_primary_approval_mismatch");
  assert.equal(await primaryAdmission(site({ hostFingerprint: "3".repeat(64) }), ids), "hns_primary_approval_mismatch");
  const moved = site({ ipv4: "192.0.2.11" });
  assert.equal(await primaryAdmission(moved, ids), "hns_primary_approval_mismatch");
  results.push("moved");
  await rm(p.configurationFile);
  const returned = await launch(moved);
  try {
    assert.equal(await read("/"), 503);
    assert.equal(await read(challenge), 200);
    await acceptPrimaryApproval(moved, ids, next.sign({ ...body, ipv4: "192.0.2.11", sequence: 5 }));
    await opened();
    results.push("reapproved");
  } finally { await returned.stop(); }
  await writeFile(current, savedBytes);
  assert.equal(await primaryAdmission(p, ids), "hns_primary_approval_older");
  await assert.rejects(acceptPrimaryApproval(p, ids, good));
  await writeFile(current, "{");
  assert.equal(await primaryAdmission(moved, ids), "hns_primary_approval_damaged");
  const closed = await launch(moved);
  try { assert.equal(await read("/"), 503); } finally { await closed.stop(); }
  results.push("rollback refused");
  }
} finally {
  await f.close();
  for (const fn of cleanup) await fn();
  await rm(f.root, { recursive: true, force: true });
}
process.stdout.write(JSON.stringify(results));
