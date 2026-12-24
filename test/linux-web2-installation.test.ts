import assert from "node:assert/strict";
import test from "node:test";
import {
  mkdir,
  writeFile,
  readFile,
  mkdtemp,
  readlink,
} from "node:fs/promises";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawn, execFileSync } from "node:child_process";
import { join } from "node:path";
import { createPublicClient, http, type PublicClient, type Hex } from "viem";
import { acquireWeb2ServiceControl } from "../deploy/linux/web2-service-lease.ts";
import { authenticateWeb2Enrollment, pendingWeb2Activation, pendingWeb2Setup, registrationRecordedOnInclusion,
  type Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import {
  installationAuthorityFixture,
  availablePorts,
} from "./fixtures/linux-web2-installation.ts";

// Observable process lifetime, rather than a mocked lock: two clean foreground
// boots must retain one installation while a competitor/crash cannot take it.
test(
  "Web2 service control supports clean process restart and refuses competing or crashed ownership",
  { timeout: 20000 },
  async (t) => {
    assert(process.env.TMPDIR);
    const root = await mkdtemp(join(process.env.TMPDIR, "web2-control-"));
    const module = new URL(
      "../deploy/linux/web2-service-lease.ts",
      import.meta.url,
    ).href;
    const children: ReturnType<typeof spawn>[] = [];
    t.after(async () => {
      for (const child of children)
        if (child.exitCode === null && child.signalCode === null) {
          const terminal = once(child, "exit");
          child.kill("SIGKILL");
          await terminal;
        }
    });
    async function boot(directory: string) {
      const script = `import {acquireWeb2ServiceControl} from ${JSON.stringify(module)};
      const control=await acquireWeb2ServiceControl(process.argv[1],"restart-fixture");
      process.stdout.write(JSON.stringify({operationId:control.lease.operationId,directory:control.lease.directory})+"\\n");
      for await(const data of process.stdin){
        if(data.toString().trim()!=="stop")throw Error("unexpected fixture command");
        await control.lease.record("fixture-foreground-stopped",{persistentContainersUntouched:true});
        await control.closeControl();
        break;
      }`;
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", script, directory],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      children.push(child);
      const terminal = once(child, "exit");
      let output = "",
        errors = "";
      child.stderr!.on("data", (chunk) => {
        errors += chunk;
      });
      const ready = new Promise<{ operationId: string; directory: string }>(
        (resolve, reject) => {
          child.stdout!.on("data", (chunk) => {
            output += chunk;
            if (output.includes("\n")) resolve(JSON.parse(output.trim()));
          });
          child.once("error", reject);
          child.once("exit", (code) =>
            reject(Error("fixture exited before ready: " + code + errors)),
          );
        },
      );
      return { child, terminal, ready, errors: () => errors };
    }
    const clean = join(root, "clean");
    await mkdir(clean, { mode: 0o700 });
    const first = await boot(clean),
      a = await first.ready;
    const originalLock = await readFile(
      join(clean, "active-web2-service.json"),
    );
    const firstBootOriginal = await readFile(
      join(a.directory, "active-operation.json"),
    );
    await assert.rejects(acquireWeb2ServiceControl(clean, "restart-fixture"), {
      code: "EEXIST",
    });
    assert.deepEqual(
      await readFile(join(clean, "active-web2-service.json")),
      originalLock,
    );
    first.child.stdin!.end("stop\n");
    assert.deepEqual(await first.terminal, [0, null], first.errors());
    const second = await boot(clean),
      b = await second.ready;
    assert.notEqual(a.operationId, b.operationId);
    assert.notEqual(a.directory, b.directory);
    assert.deepEqual(
      await readFile(join(a.directory, "active-operation.json")),
      firstBootOriginal,
      "the first boot journal is preserved",
    );
    second.child.stdin!.end("stop\n");
    assert.deepEqual(await second.terminal, [0, null], second.errors());
    const crashed = join(root, "crashed");
    await mkdir(crashed, { mode: 0o700 });
    const third = await boot(crashed);
    await third.ready;
    const crashLock = await readFile(join(crashed, "active-web2-service.json"));
    third.child.kill("SIGKILL");
    assert.deepEqual(await third.terminal, [null, "SIGKILL"]);
    await assert.rejects(
      acquireWeb2ServiceControl(crashed, "restart-fixture"),
      { code: "EEXIST" },
    );
    assert.deepEqual(
      await readFile(join(crashed, "active-web2-service.json")),
      crashLock,
    );
    await mkdir(".local/linux-web2-installation", { recursive: true });
    await writeFile(
      ".local/linux-web2-installation/service-control-restart.json",
      JSON.stringify({
        root,
        boots: [a, b],
        competitorRefused: true,
        crashRefused: true,
        persistentResourcesNotControlledByLease: true,
      }) + "\n",
    );
  },
);

test("initial setup inclusion never supplies an ordinary safe installation checkpoint", async (t) => {
  const f = await installationAuthorityFixture();
  t.after(f.close);
  const receipt = await f.chain.client.getTransactionReceipt({ hash: f.chain.original.transactionHash });
  const authority = { ...f.authority, client: createPublicClient({
    transport: http(f.chain.deployment.rpcUrl, { retryCount: 0 }), cacheTime: 0,
  }) };
  const pinned = structuredClone(f.draft);
  pinned.enrollment.operations[0]!.receipt = {
    transactionHash: receipt.transactionHash, blockNumber: String(receipt.blockNumber), blockHash: receipt.blockHash,
  };
  await f.chain.holdSafe(receipt.blockNumber - 1n);
  await assert.rejects(pendingWeb2Activation(authority.client, ("0x" + "ab".repeat(32)) as Hex), {
    code: "web2_activation_transaction_pending", status: 503,
  });
  const early = await authenticateWeb2Enrollment({ ...authority, initialSetup: true }, pinned);
  assert.ok("includedBlock" in early);
  await assert.rejects(authenticateWeb2Enrollment(authority, pinned), /registration_not_safe/);
  f.chain.releaseSafe();
  assert.ok("safeBlock" in await authenticateWeb2Enrollment(authority, pinned));
});

test("a replaced block lets a first plan continue only with its own registration", async (t) => {
  const f = await installationAuthorityFixture();
  t.after(f.close);
  const { chain } = f, { rawTransaction, transactionHash } = chain.original;
  const client = createPublicClient({ transport: http(chain.deployment.rpcUrl, { retryCount: 0 }), cacheTime: 0 });
  const authority = { ...f.authority, client };
  const setup = { ...authority, initialSetup: true };
  const receipt = await client.getTransactionReceipt({ hash: transactionHash });
  const draft = structuredClone(f.draft);
  draft.enrollment.operations[0]!.receipt = {
    transactionHash, blockNumber: String(receipt.blockNumber), blockHash: receipt.blockHash,
  };
  await chain.holdSafe(receipt.blockNumber - 1n);
  let parent = chain.beforeRegistration, balance = 1;
  // Really replaces the registration's block. A balance keeps the hashes new.
  async function fork(include: boolean) {
    assert.equal(await chain.rpc("evm_revert", [parent]), true);
    parent = await chain.rpc("evm_snapshot");
    await chain.rpc("anvil_setBalance", ["0x" + "7".repeat(40), "0x" + (balance++).toString(16)]);
    await chain.rpc("anvil_mine", ["0x3", "0x0"]);
    if (include) {
      await chain.rpc("eth_sendRawTransaction", [rawTransaction]);
      await client.waitForTransactionReceipt({ hash: transactionHash });
    }
    await chain.rpc("anvil_mine", ["0x60", "0x0"]);
  }
  const plan = (enrollment: Web2InstallPlan["enrollment"]) =>
    ({ generation: 1, enrollment, draft }) as unknown as Web2InstallPlan;

  const early = plan(await authenticateWeb2Enrollment(setup, draft));
  const signed = structuredClone(early);
  assert.equal(await pendingWeb2Setup(client, early), true);
  await fork(false);
  await assert.rejects(pendingWeb2Setup(client, early), { code: "install_chain_reorganized" });
  await assert.rejects(authenticateWeb2Enrollment(setup, draft), { code: "original_install_transaction_unavailable" });
  await fork(true);
  assert.equal(await pendingWeb2Setup(client, early), true);
  const present = await client.getTransactionReceipt({ hash: transactionHash });
  assert.notEqual(present.blockHash, receipt.blockHash);
  const moved = await authenticateWeb2Enrollment(setup, draft);
  assert.equal(moved.transactionHash, transactionHash);
  assert.equal(moved.registrationBlockHash, present.blockHash);
  // A recorded block that is still on the chain contradicts the receipt.
  const contradicts = structuredClone(draft), other = await client.getBlock({ blockNumber: present.blockNumber + 1n });
  contradicts.enrollment.operations[0]!.receipt = { transactionHash, blockNumber: String(other.number), blockHash: other.hash };
  await assert.rejects(authenticateWeb2Enrollment(setup, contradicts), { code: "install_chain_reorganized" });

  chain.releaseSafe();
  assert.equal(await pendingWeb2Setup(client, early), false);
  const settled = await authenticateWeb2Enrollment(
    { ...authority, registrationMayMove: registrationRecordedOnInclusion(early) }, draft);
  assert.ok("safeBlock" in settled);
  assert.deepEqual(early, signed);
  // Evidence recorded at safe keeps its exact block, also for the same transaction.
  assert.equal(registrationRecordedOnInclusion(plan(settled)), false);
  await assert.rejects(authenticateWeb2Enrollment(authority, draft), { code: "install_chain_reorganized" });

  // An installation-first plan names the approval block, not a registration.
  await fork(false);
  await chain.holdSafe(receipt.blockNumber - 1n);
  const anchor = await client.getBlock();
  const approved = plan({ schema: "pirate.linux-web2-installation-authorization/1",
    includedBlock: String(anchor.number), includedBlockHash: anchor.hash } as Web2InstallPlan["enrollment"]);
  assert.equal(registrationRecordedOnInclusion(approved), false);
  assert.equal(await pendingWeb2Setup(client, approved), true);
  await fork(false);
  await assert.rejects(pendingWeb2Setup(client, approved), { code: "install_chain_reorganized" });
  await fork(true);
  assert.equal(await pendingWeb2Setup(client, approved), true);
  chain.releaseSafe();
  assert.equal(await pendingWeb2Setup(client, approved), false);
});

test(
  "Web2 installation authenticates the original enrollment and refuses changed source, configuration or stale evidence",
  { timeout: 120000 },
  async (t) => {
    const f = await installationAuthorityFixture();
    t.after(f.close);
    const original = await authenticateWeb2Enrollment(f.authority, f.draft);
    assert.equal(original.transactionHash, f.chain.original.transactionHash);
    assert.equal(original.configurationRevision, 1);
    assert.ok("safeBlock" in original);
    const observed = await f.chain.client.getTransactionReceipt({
      hash: original.transactionHash,
    });
    assert.equal(observed.status, "success");
    const evidence = {
      transactionHash: original.transactionHash,
      transactionIndex: observed.transactionIndex,
      blockHash: observed.blockHash,
      blockNumber: String(observed.blockNumber),
    };
    const pinned = structuredClone(f.draft);
    pinned.enrollment.operations[0]!.receipt = evidence;
    assert.equal(
      (await authenticateWeb2Enrollment(f.authority, pinned)).transactionHash,
      original.transactionHash,
    );
    for (const incomplete of [
      {}, { discovered: true }, { transactionHash: original.transactionHash },
      { blockHash: observed.blockHash, blockNumber: String(observed.blockNumber) },
    ]) {
      const changed = structuredClone(f.draft);
      changed.enrollment.operations[0]!.receipt = incomplete;
      await assert.rejects(
        authenticateWeb2Enrollment(f.authority, changed),
        /install_chain_reorganized/,
      );
    }
    for (const mutation of [
      { transactionHash: "0x" + "ff".repeat(32) },
      { transactionIndex: observed.transactionIndex + 1 },
      { blockHash: "0x" + "ff".repeat(32) },
      { blockNumber: String(observed.blockNumber + 1n) },
    ]) {
      const changed = structuredClone(f.draft);
      changed.enrollment.operations[0]!.receipt = { ...evidence, ...mutation };
      await assert.rejects(
        authenticateWeb2Enrollment(f.authority, changed),
        /install_chain_reorganized/,
      );
    }
    const head = await f.chain.client.getBlock({
      blockNumber: BigInt(original.safeBlock),
    });
    f.setNow(head.timestamp + 600n);
    assert.equal(
      (await authenticateWeb2Enrollment(f.authority, f.draft)).transactionHash,
      original.transactionHash,
    );
    f.setNow(head.timestamp + 601n);
    await assert.rejects(
      authenticateWeb2Enrollment(f.authority, f.draft),
      /install_directory_unavailable/,
    );
    f.setNow(BigInt(Math.floor(Date.now() / 1000)));
    await assert.rejects(
      authenticateWeb2Enrollment(
        {
          ...f.authority,
          deployment: {
            ...f.authority.deployment,
            sourceCommit: "0".repeat(40),
          },
        },
        f.draft,
      ),
      /unadmitted_install_deployment/,
    );

    const wrong = structuredClone(f.draft);
    const deploymentBlock = await f.chain.client.getBlock({
      blockNumber: f.chain.profile.deploymentBlock,
    });
    assert(deploymentBlock.transactions[0]);
    wrong.enrollment.operations[0]!.transactionHash =
      deploymentBlock.transactions[0];
    await assert.rejects(authenticateWeb2Enrollment(f.authority, wrong));

    const snapshot = await f.chain.rpc("evm_snapshot");
    await f.chain.nextRevision(); // real non-role app-label change with new CID/event
    await assert.rejects(
      authenticateWeb2Enrollment(f.authority, f.draft),
      /install_current_authority_changed/,
    );
    assert.equal(await f.chain.rpc("evm_revert", [snapshot]), true);
    assert.equal(
      (await authenticateWeb2Enrollment(f.authority, f.draft)).transactionHash,
      original.transactionHash,
    );
    const code = await f.chain.client.getCode({
      address: f.draft.deployment.posts.address,
    });
    assert(code);
    await f.chain.rpc("anvil_setCode", [
      f.draft.deployment.posts.address,
      "0x60006000fd",
    ]);
    await f.chain.rpc("anvil_mine", ["0x40", "0x0"]);
    await assert.rejects(
      authenticateWeb2Enrollment(f.authority, f.draft),
      /install_posts_source_changed/,
    );
    await mkdir(".local/linux-web2-installation", { recursive: true });
    await writeFile(
      ".local/linux-web2-installation/chain-authority.json",
      JSON.stringify({
        original,
        source: f.authority.deployment,
        exactExpiryChecked: true,
        nonRoleRevisionRefused: true,
        actualSnapshotRevertChecked: true,
        changedPostsCodeRefused: true,
      }) + "\n",
    );
  },
);

test("paired Web2 setup keeps its destination, captured secret and actual private forwarder boundary", async (t) => {
  const { startPairedOperator, PairedOperatorStartupFailure } = await import(
    "../deploy/linux/bootstrap-local-target.ts"
  );
  const { acquireOperation } = await import("../deploy/linux/backend-state.ts");
  assert(process.env.TMPDIR);
  const root = await mkdtemp(join(process.env.TMPDIR, "web2-pair-"));
  await mkdir(join(root, "control"), { mode: 0o700 });
  await mkdir(join(root, "nonces"), { mode: 0o700 });
  const lease = await acquireOperation(
    join(root, "control"),
    "web2-pair",
    "web2-paired-fixture",
    { purpose: "real paired HTTP transport" },
    await readlink("/proc/self/ns/pid"),
  );
  const secret = randomBytes(32),
    code = secret.toString("base64url"),
    [frontPort, innerPort] = await availablePorts(2) as [number, number];
  let resume!: () => void,
    entered!: () => void,
    first = true;
  const paused = new Promise<void>((r) => {
      resume = r;
    }),
    waiting = new Promise<void>((r) => {
      entered = r;
    });
  const task = startPairedOperator({
    installationId: lease.installationId,
    frontPort,
    innerPort,
    pairingSecret: secret,
    setup: "linux-web2",
    pairingNonceDirectory: join(root, "nonces"),
    async assertHeld() {
      await lease.assertHeld();
      if (first) {
        first = false;
        entered();
        await paused;
      }
    },
    async createRuntime(authorization) {
      // Echo transport only; production proxy authorization is exercised here.
      const server = createServer((req, res) => {
        void authorization.authorize(req, "read").then(
          () => {
            res
              .writeHead(200, { "content-type": "application/json" })
              .end(JSON.stringify({ path: req.url, host: req.headers.host }));
          },
          () => res.writeHead(403).end(),
        );
      });
      return {
        server,
        async listen(port) {
          server.listen(port, "127.0.0.1");
          await once(server, "listening");
        },
        close: () =>
          new Promise<void>((resolve, reject) =>
            server.close((e) => (e ? reject(e) : resolve())),
          ),
      };
    },
  });
  await waiting;
  secret.fill(0);
  resume();
  const paired = await task;
  t.after(() => paired.close());
  const call = (path: string, init: RequestInit = {}) =>
    fetch(paired.origin + path, {
      signal: AbortSignal.timeout(3000),
      redirect: "manual",
      ...init,
    });
  const direct = await fetch(`http://127.0.0.1:${innerPort}/private`, {
    signal: AbortSignal.timeout(3000),
  });
  assert.equal(
    direct.status,
    403,
    "the private runtime requires the real proxy credential",
  );
  assert.equal(
    (
      await call("/pair", {
        method: "POST",
        headers: { Origin: "https://attacker.example" },
        body: new URLSearchParams({ code }),
      })
    ).status,
    403,
  );
  const linked = await call("/pair", {
    method: "POST",
    headers: { Origin: paired.origin },
    body: new URLSearchParams({ code }),
  });
  assert.equal(linked.status, 303);
  assert.equal(linked.headers.get("location"), "/?setup=linux-web2");
  const cookie = linked.headers.get("set-cookie")?.split(";")[0];
  assert(cookie);
  const response = await call("/api/setup", { headers: { Cookie: cookie } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    path: "/api/setup",
    host: `127.0.0.1:${innerPort}`,
  });
  assert.equal(
    (
      await call("/api/setup", {
        method: "POST",
        headers: { Cookie: cookie, Origin: "https://attacker.example" },
      })
    ).status,
    403,
  );
  let cleanupUnavailable = true;
  const finishSetup = async () => {
    if (cleanupUnavailable) throw Error("injected_setup_cleanup_unavailable");
  };
  await assert.rejects(
    paired.close(finishSetup),
    /paired_runtime_custody_retained/,
  );
  cleanupUnavailable = false;
  await paired.close(finishSetup);
  await assert.rejects(call("/api/setup", { headers: { Cookie: cookie } }));

  // Fail the actual proxy bind AFTER the inner runtime starts, then refuse its
  // first cleanup. The error must carry the original cleanup owner, not lose it.
  const conflict = createServer((_req, res) => res.end("owned port conflict"));
  conflict.listen(frontPort, "127.0.0.1");
  await once(conflict, "listening");
  t.after(
    () => new Promise<void>((resolve) => conflict.close(() => resolve())),
  );
  const controlDirectory = join(root, "startup-control");
  await mkdir(controlDirectory, { mode: 0o700 });
  const control = await acquireWeb2ServiceControl(
    controlDirectory,
    "web2-paired-fixture",
  );
  let cleanupBlocked = true;
  const inner = createServer((_req, res) => res.end("original inner runtime"));
  let startup: InstanceType<typeof PairedOperatorStartupFailure> | undefined;
  t.after(async () => {
    cleanupBlocked = false;
    await startup?.close();
    await control.closeControl();
  });
  try {
    await startPairedOperator({
      installationId: control.lease.installationId,
      frontPort,
      innerPort,
      pairingSecret: randomBytes(32),
      pairingNonceDirectory: join(root, "nonces"),
      assertHeld: control.lease.assertHeld,
      async createRuntime() {
        return {
          server: inner,
          async listen(port) {
            inner.listen(port, "127.0.0.1");
            await once(inner, "listening");
          },
          async close() {
            if (cleanupBlocked)
              throw Error("fixture_runtime_cleanup_unavailable");
            await new Promise<void>((resolve, reject) =>
              inner.close((error) => (error ? reject(error) : resolve())),
            );
          },
        };
      },
    });
    assert.fail("occupied front port must fail startup");
  } catch (error) {
    assert(error instanceof PairedOperatorStartupFailure);
    startup = error;
  }
  assert(inner.listening, "the unresolved original runtime is still owned");
  await assert.rejects(startup.close(), /fixture_runtime_cleanup_unavailable/);
  await control.lease.assertHeld();
  await assert.rejects(
    acquireWeb2ServiceControl(controlDirectory, "web2-paired-fixture"),
    { code: "EEXIST" },
  );
  cleanupBlocked = false;
  await startup.close();
  assert.equal(inner.listening, false);
  await control.closeControl();
});

test("paired native installation replies can exceed thirty seconds without extending ordinary requests", { timeout: 65000 }, async (t) => {
  const { startPairedOperator } = await import("../deploy/linux/bootstrap-local-target.ts");
  const { hostedWizardFixture } = await import("./fixtures/web2-hosted-wizard.ts");
  const fixture = await hostedWizardFixture();
  t.after(fixture.close);
  assert(process.env.TMPDIR);
  const root = await mkdtemp(join(process.env.TMPDIR, "web2-long-pair-"));
  await mkdir(join(root, "nonces"), { mode: 0o700 });
  const [frontPort, innerPort] = await availablePorts(2) as [number, number];
  const secret = randomBytes(32), code = secret.toString("base64url");
  const identity = await fixture.state(), originalBroadcasts = fixture.broadcasts();
  const replies: Array<{ method: string; path: string; status: number }> = [];
  const handled = new Map<string, () => void>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const paired = await startPairedOperator({
    installationId: "long-native-reply", frontPort, innerPort, pairingSecret: secret,
    setup: "linux-web2", pairingNonceDirectory: join(root, "nonces"),
    async assertHeld() {},
    async createRuntime(authorization) {
      const server = createServer((req, res) => {
        void (async () => {
          await authorization.authorize(req, "write");
          let body = "";
          for await (const chunk of req) body += chunk;
          // Delay only the transport of the genuine unavailable-installer reply.
          // The real Wizard, CSRF, journal and original enrollment stay intact.
          const reply = await fixture.raw(req.method!, req.url!, body ? JSON.parse(body) : undefined);
          replies.push({ method: req.method!, path: req.url!, status: reply.status });
          handled.get(req.url!)?.();
          const timer = setTimeout(() => {
            timers.delete(timer);
            res.writeHead(reply.status, { "content-type": "application/json" }).end(JSON.stringify(reply.body));
          }, 31000);
          timers.add(timer);
        })().catch(() => res.writeHead(403).end());
      });
      return { server, async listen(port) { server.listen(port, "127.0.0.1"); await once(server, "listening"); },
        async close() { for (const timer of timers) clearTimeout(timer); server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())); } };
    },
  });
  t.after(() => paired.close());
  const linked = await fetch(paired.origin + "/pair", { method: "POST", redirect: "manual", headers: { Origin: paired.origin }, body: new URLSearchParams({ code }) });
  assert.equal(linked.status, 303);
  const cookie = linked.headers.get("set-cookie")!.split(";")[0]!;
  const state = await fixture.raw("GET", "/api/web2/state");
  const nativePaths = ["/api/web2/installation-prepare", "/api/web2/install", "/api/web2/installation-status", "/api/web2/installation-observe"];
  const request = async (method: string, path: string, revision = identity.revision) => {
    const started = performance.now();
    const response = await fetch(paired.origin + path, { method, headers: { Cookie: cookie, Origin: paired.origin, "content-type": "application/json", "x-wizard-token": String(state.body.csrf) },
      ...(method === "POST" ? { body: JSON.stringify({ revision }) } : {}), signal: AbortSignal.timeout(45000) });
    return { response, body: await response.json(), elapsedMs: performance.now() - started };
  };
  const nativeRequests = [];
  for (const path of nativePaths) {
    const observed = new Promise<void>(resolve => handled.set(path, resolve));
    const current = await fixture.state();
    nativeRequests.push(request("POST", path, current.revision));
    // The actual journal refuses a stale revision. Let each real refusal settle
    // before issuing the next original request; their delayed replies overlap.
    await observed;
  }
  const outcomes = await Promise.allSettled([
    ...nativeRequests,
    request("POST", "/api/web2/state"), request("GET", nativePaths[0]!), request("POST", nativePaths[0] + "?extra=1"),
  ]);
  for (const outcome of outcomes.slice(0, nativePaths.length)) {
    assert.equal(outcome.status, "fulfilled", "the actual paired native reply must survive thirty seconds");
    assert.equal(outcome.value.response.status, 503);
    assert(outcome.value.body && typeof outcome.value.body === "object" && "code" in outcome.value.body);
    assert.equal(outcome.value.body.code, "web2_installation_unavailable");
    assert(outcome.value.elapsedMs >= 31000);
  }
  for (const outcome of outcomes.slice(nativePaths.length)) assert.equal(outcome.status, "rejected", "only the exact POST routes receive the longer bound");
  assert.equal(fixture.broadcasts(), originalBroadcasts);
  assert.deepEqual((await fixture.state()).selection, identity.selection);
  await mkdir(".local/linux-web2-installation", { recursive: true });
  await writeFile(".local/linux-web2-installation/paired-long-reply.json", JSON.stringify({ replies, outcomes: outcomes.map(result => result.status), originalBroadcasts, finalBroadcasts: fixture.broadcasts(), scope: "actual paired proxy and genuine unavailable installer, not installed success" }) + "\n");
});

test(
  "Web2 native initialization keeps one signed original and binds actual login sessions in D1",
  { timeout: 120000 },
  async (t) => {
    const f = await installationAuthorityFixture();
    t.after(f.close);
    const { nativeProducerFixture } = await import(
      "./application-native-producer-fixture.ts"
    );
    const database = await nativeProducerFixture(false);
    t.after(database.dispose);
    const { nativeBusinessTransition } = await import(
      "../packages/community/native-business-transition.ts"
    );
    const { initializeWeb2NativeOriginal, web2NativeOriginal } = await import(
      "../packages/community/web2-native-business-binding.ts"
    );
    const { nativeCanonical, nativeDigest } = await import(
      "../packages/community/native-business-binding.ts"
    );
    const { signRecord, canonicalDigest } = await import(
      "../deploy/linux/installed-records.ts"
    );
    const { default: application } = await import(
      "../services/linux-community.ts"
    );
    const schema = await readFile(
      "packages/community/native-business.sql",
      "utf8",
    );
    await database.db.batch(nativeBusinessTransition(database.db, schema));
    const keys = generateKeyPairSync("ed25519"),
      privateKey = keys.privateKey.export({ format: "der", type: "pkcs8" });
    const trust = {
      keyId: "public-web2-native-fixture",
      spki: keys.publicKey
        .export({ format: "der", type: "spki" })
        .toString("base64"),
    };
    const body = {
      schema: "pirate.linux-web2-install-plan/1" as const,
      planId: "web2-" + f.draft.enrollment.enrollmentId.slice(2),
      installationId: "web2-native-fixture-installation",
      durableScope: "a".repeat(64),
      generation: 2,
      draft: f.draft,
      releaseArtifactDigest: "0x" + "b".repeat(64),
      releaseSourceDigest: "0x" + "c".repeat(64),
      targetDigest: "d".repeat(64),
      hostFingerprint: "fixture-only-no-host-qualification",
      enrollment: await authenticateWeb2Enrollment(f.authority, f.draft),
      registrationAuthority: {
        registrar: f.authority.registrar,
        registrarRevision: String(f.authority.registrarRevision),
        maxSafeBlockAgeSeconds: "600",
      },
    };
    // Signed application identity fixture only. Never passed to the host's full
    // release verifier or represented as an installed filesystem/code proof.
    const release = {
      schema: "pirate.complete-linux-web2-release/1" as const,
      artifactDigest: body.releaseArtifactDigest,
      sourceDigest: body.releaseSourceDigest,
      graph: {
        installationId: body.installationId,
        durableScope: body.durableScope,
        directoryRuntimeBinding: JSON.stringify(f.draft.deployment),
      },
    };
    const original = {
      schema: "pirate.web2-native-application-original/1" as const,
      trust,
      durableScope: body.durableScope,
      record: signRecord(body, trust, privateKey),
      release: signRecord(release, trust, privateKey),
    };
    const raw = nativeCanonical(original),
      digest = await initializeWeb2NativeOriginal(database.db, raw);
    // The optional attachment digest is part of both independently signed
    // originals. A newer parser must still accept the unmodified V1 original.
    const attachmentDigest = `0x${"a7".repeat(32)}` as Hex;
    const attached = {
      ...original,
      record: signRecord({ ...body, publishingAttachmentDigest: attachmentDigest }, trust, privateKey),
      release: signRecord({ ...release, publishingAttachmentDigest: attachmentDigest }, trust, privateKey),
    };
    assert.equal((await web2NativeOriginal(nativeCanonical(attached))).record.body.publishingAttachmentDigest, attachmentDigest);
    await assert.rejects(web2NativeOriginal(nativeCanonical({
      ...attached, release: original.release,
    })), /web2_native_original_binding_changed/);
    await assert.rejects(web2NativeOriginal(nativeCanonical({
      ...attached, record: signRecord({ ...body, publishingAttachmentDigest: `0x${"a8".repeat(32)}` },trust,privateKey),
    })), /web2_native_original_binding_changed/);
    assert.equal(await initializeWeb2NativeOriginal(database.db, raw), digest);
    await assert.rejects(
      web2NativeOriginal(
        nativeCanonical({
          ...original,
          release: signRecord(
            { ...release, files: { "host-inventory": "a".repeat(64) } },
            trust,
            privateKey,
          ),
        }),
      ),
      /invalid_fields/,
      "a separately signed app identity cannot carry the host artifact inventory",
    );
    const env = {
      ...database.env,
      COMMUNITY_NAME: f.draft.name,
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(f.draft.deployment),
      NATIVE_APPLICATION_ORIGINAL_JSON: raw,
    };
    const call = (path: string, init: RequestInit = {}) =>
      application.fetch(new Request(f.draft.origin + path, init), env);
    const changedAttachment=await application.fetch(new Request(f.draft.origin+"/api/session"),{...env,WEB2_PUBLISHING_ATTACHMENT_SHA256:attachmentDigest});
    assert.equal(changedAttachment.status,503);
    assert.deepEqual(await changedAttachment.json(),{error:"web2_publishing_attachment_changed"});
    const post = (path: string, value: unknown) =>
      call(path, {
        method: "POST",
        headers: { Origin: f.draft.origin, "Content-Type": "application/json" },
        body: JSON.stringify(value),
      });
    const challenge = await post("/api/auth/challenge", {
      address: database.wallet.address,
    });
    assert.equal(challenge.status, 200, await challenge.clone().text());
    const c = (await challenge.json()) as { id: string; message: string };
    const verified = await post("/api/auth/verify", {
      id: c.id,
      signature: await database.wallet.signMessage({ message: c.message }),
    });
    assert.equal(verified.status, 200, await verified.clone().text());
    const cookie = verified.headers.get("set-cookie")?.split(";")[0];
    assert(cookie);
    assert.equal(
      (await call("/api/session", { headers: { Cookie: cookie } })).status,
      200,
    );
    const binding = await database.db
      .prepare(
        "SELECT original_digest,request_id FROM native_business_bindings WHERE kind='session'",
      )
      .first<{ original_digest: string; request_id: string }>();
    assert.deepEqual(binding, { original_digest: digest, request_id: c.id });
    assert.equal(await initializeWeb2NativeOriginal(database.db, raw), digest);
    assert.equal(
      (await call("/api/session", { headers: { Cookie: cookie } })).status,
      200,
      "re-initialization must retain the actual session",
    );
    await filesOfOneRelease(application, env, f.draft.origin);
    const changed = {
      ...original,
      record: signRecord({ ...body, generation: 3 }, trust, privateKey),
    };
    await assert.rejects(
      initializeWeb2NativeOriginal(database.db, nativeCanonical(changed)),
      /CHECK constraint failed/,
    );
    const retained = await database.db
      .prepare(
        "SELECT original_digest,original_json FROM native_application_original WHERE singleton=1",
      )
      .first<{ original_digest: string; original_json: string }>();
    assert.deepEqual(retained, {
      original_digest: nativeDigest(original),
      original_json: raw,
    });
    const forged = structuredClone(original);
    forged.record.body.generation = 4;
    await assert.rejects(
      initializeWeb2NativeOriginal(database.db, nativeCanonical(forged)),
    );
    const changedOriginal = await application.fetch(
      new Request(f.draft.origin + "/api/session", {
        headers: { Cookie: cookie },
      }),
      { ...env, NATIVE_APPLICATION_ORIGINAL_JSON: nativeCanonical(changed) },
    );
    assert.equal(changedOriginal.status, 503);
    assert.deepEqual(await changedOriginal.json(), {
      error: "web2_native_original_changed",
    });
    await mkdir(".local/web2-owner-signing-implementation/native",{recursive:true});
    await writeFile(
      ".local/web2-owner-signing-implementation/native/original.json",
      JSON.stringify({
        digest,
        planDigest: canonicalDigest(body),
        checkedRevision:execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim(),
        publishingAttachmentDigest:attachmentDigest,
        attachmentOriginalDigest:nativeDigest(attached),
        registrationTransaction:f.chain.original.transactionHash,
        originalRetained: true,
        actualSessionBound: true,
        changedOriginalRefused: true,
      }) + "\n",
    );
  },
);

test(
  "Web2 installation owns its draft and original transaction before deferred RPC reads",
  { timeout: 120000 },
  async (t) => {
    const f = await installationAuthorityFixture();
    t.after(f.close);
    let entered!: () => void, resume!: () => void;
    const reading = new Promise<void>((resolve) => {
        entered = resolve;
      }),
      paused = new Promise<void>((resolve) => {
        resume = resolve;
      });
    const client: PublicClient = {
      ...f.authority.client,
      async getBlock(args: Parameters<PublicClient["getBlock"]>[0]) {
        if (args && "includeTransactions" in args && args.includeTransactions) {
          entered();
          await paused;
        }
        return f.authority.client.getBlock(args);
      },
    } as PublicClient;
    const input = structuredClone(f.draft),
      expected = input.enrollment.operations[0]!.transactionHash;
    const pending = authenticateWeb2Enrollment(
      { ...f.authority, client },
      input,
    );
    await reading;
    input.enrollment.operations[0]!.transactionHash =
      `0x${"f".repeat(64)}` as Hex;
    input.configuration.app.label = "mutated while awaiting RPC";
    resume();
    const result = await pending;
    assert.equal(result.transactionHash, expected);
    assert.equal(result.configurationRevision, 1);
    assert.equal(
      (await authenticateWeb2Enrollment(f.authority, f.draft)).transactionHash,
      expected,
    );
  },
);

/** The page's own files, through the installed entry and the release's real file
 * worker. An upgrade replaces the whole release, its list of files included. */
async function filesOfOneRelease(
  application: { fetch(request: Request, env: never): Promise<Response> },
  installed: { DB: D1Database },
  origin: string,
) {
  const { default: worker } = (await import(
    new URL("../deploy/linux/assets.worker.mjs", import.meta.url).href
  )) as { default: { fetch(request: Request, env: unknown): Promise<Response> } };
  const release = (files: Record<string, string>) => {
    const seen = { database: 0, failing: false };
    const count = <T extends object>(target: T): T => new Proxy(target, {
      get(from, name) {
        const value = Reflect.get(from, name) as unknown;
        if (typeof value !== "function") return value;
        return (...input: unknown[]) => {
          seen.database++;
          return (value as (...all: unknown[]) => unknown).apply(from, input);
        };
      },
    });
    const assets = {
      ASSET_INDEX_JSON: JSON.stringify(Object.fromEntries(Object.keys(files).map((name) => [name, {
        sha256: "a".repeat(64),
        contentType: name.endsWith(".html") ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8",
      }]))),
      FILES: { fetch: async (request: Request) =>
        new Response(request.method === "HEAD" ? null : files[new URL(request.url).pathname.slice(1)]) },
    };
    const env = { ...installed, DB: count(installed.DB),
      ASSETS: { fetch: async (request: Request) => {
        if (seen.failing) throw new Error("file service gone");
        return worker.fetch(request, assets);
      } } };
    return { seen, get: (path: string, accept = "*/*", method = "GET", host = origin) =>
      application.fetch(new Request(host + path, { method, headers: { accept } }), env as never) };
  };
  const names = Array.from({ length: 17 }, (_, at) => `app/assets/part-Old${String(at).padStart(5, "0")}.js`);
  const before = release({ "index.html": "<html>old</html>", "app/assets/plain.js": "plain",
    ...Object.fromEntries(names.map((name) => [name, "old " + name])) });
  const page = await before.get("/", "text/html"), policy = page.headers.get("content-security-policy");
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.ok(before.seen.database > 0, "the page itself still checks the installation");
  before.seen.database = 0;
  const answers = await Promise.all(names.map((name) => before.get("/" + name)));
  for (const [at, answer] of answers.entries()) {
    assert.equal(answer.status, 200);
    assert.equal(await answer.text(), "old " + names[at]);
    assert.equal(answer.headers.get("cache-control"), "public, max-age=31536000, immutable");
    // A worker script takes its policy from its own answer.
    assert.equal(answer.headers.get("content-security-policy"), policy);
    assert.equal(answer.headers.get("x-content-type-options"), "nosniff");
  }
  const head = await before.get("/" + names[0], "*/*", "HEAD");
  assert.deepEqual([head.status, await head.text()], [200, ""]);
  // A wrong name is no page, not even for a browser that opens it as one.
  for (const accept of ["*/*", "text/html"]) {
    const missing = await before.get("/app/assets/part-Wrong000.js", accept);
    assert.deepEqual([missing.status, await missing.text(), missing.headers.get("cache-control")], [404, "", "no-store"]);
  }
  assert.equal(before.seen.database, 0, "no file asks the database");
  // Everything whose name does not carry its digest goes the usual way.
  assert.equal((await before.get("/app/assets/plain.js")).headers.get("cache-control"), "no-store");
  assert.ok(before.seen.database > 0);
  assert.equal((await before.get("/" + names[0], "*/*", "GET", "https://other.example")).status, 403);
  assert.notEqual((await before.get("/" + names[0], "*/*", "POST")).status, 200);

  // A file service that fails is this site's own 503, never the runtime's error.
  before.seen.failing = true;
  const failed = await before.get("/" + names[0]);
  assert.deepEqual([failed.status, await failed.json()], [503, { error: "community_service_unavailable" }]);
  assert.equal(failed.headers.get("cache-control"), "no-store");
  for (const name of ["content-security-policy", "x-content-type-options", "referrer-policy", "x-frame-options", "permissions-policy"])
    assert.equal(failed.headers.get(name), page.headers.get(name), name);

  const after = release({ "index.html": "<html>new</html>", "app/assets/part-New00000.js": "new" });
  assert.equal(await (await after.get("/", "text/html")).text(), "<html>new</html>");
  assert.equal(await (await after.get("/app/assets/part-New00000.js")).text(), "new");
  const old = await after.get("/" + names[0]);
  assert.deepEqual([old.status, await old.text()], [404, ""], "an old page never gets a new file under an old name");
}
