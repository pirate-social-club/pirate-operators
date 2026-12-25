import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type test from "node:test";
import type { Address, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createWeb2DnsSetup } from "../../apps/community-wizard/server/web2-dns-setup.ts";
import type { Journal } from "../../apps/community-wizard/server/web2-journal.ts";
import { createWeb2WizardRuntime } from "../../apps/community-wizard/server/web2-runtime.ts";
import { startPairedOperator } from "../../deploy/linux/bootstrap-local-target.ts";
import type { CommunitySpeechCredential } from "../../deploy/linux/community-speech-credential.ts";
import { hashText } from "../../packages/community/common.ts";
import {
  enrollmentTypedData,
  policyHash,
} from "../../packages/community/hosted-enrollment.ts";
import { parseWeb2ProfileDocument } from "../../packages/community/web2-directory.ts";
import { prepareWeb2Registration } from "../../packages/community/web2-registration-chain.ts";
import type {
  HostedEnrollmentStatus,
  LinuxWeb2Draft,
  LinuxWeb2Installation,
  LinuxWeb2PlanSummary,
} from "../../packages/community-setup/linux-web2-profile.ts";
import { availablePorts } from "./linux-web2-installation.ts";
import { h } from "./web2-directory.ts";
import { wizardInputs } from "./web2-wizard-inputs.ts";

// Public Anvil test keys (never funded outside disposable local fixtures).
export const CONTROLLER = privateKeyToAccount(
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
);
export const PUBLISHER = privateKeyToAccount(
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
);

export const BOUNDED_WAIT_MS = 5_000;

interface ScheduledTimer {
  id: number;
  at: number;
  fn: () => void;
  cleared: boolean;
}

export function withTimeout<T>(
  promise: Promise<T>,
  label: string,
  ms = BOUNDED_WAIT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export function createGate(label: string) {
  let entered!: () => void;
  let release!: () => void;
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const releasePromise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    awaitEntered: () => withTimeout(enteredPromise, `${label} entry`),
    async wait() {
      entered();
      await withTimeout(releasePromise, `${label} release`);
    },
    release,
  };
}

export function createManualClock(startAt = 1_800_000_000_000) {
  let current = startAt;
  let nextId = 1;
  const timers = new Map<number, ScheduledTimer>();
  const clock = {
    now: () => current,
    setTimeout(fn: () => void, ms: number) {
      const id = nextId++;
      // As Node does: a delay it cannot hold becomes 1 ms.
      const delay = ms > 2_147_483_647 ? 1 : Math.max(0, ms);
      timers.set(id, { id, at: current + delay, fn, cleared: false });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout(handle: ReturnType<typeof setTimeout>) {
      const entry = timers.get(handle as unknown as number);
      if (entry) {
        entry.cleared = true;
        timers.delete(entry.id);
      }
    },
  };
  function advance(ms: number) {
    assert(ms >= 0);
    const target = current + ms;
    while (true) {
      let earliest: ScheduledTimer | undefined;
      for (const entry of timers.values()) {
        if (!entry.cleared && entry.at <= target && (!earliest || entry.at < earliest.at)) {
          earliest = entry;
        }
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      current = earliest.at;
      earliest.fn();
    }
    current = target;
  }
  return { clock, advance };
}

export function createEchoRuntime(onRequest?: (url: string, respond: () => void) => void) {
  const server = createServer((req, res) => {
    const finish = () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, url: req.url }));
    };
    if (onRequest) onRequest(req.url ?? "/", finish);
    else finish();
  });
  return {
    server,
    listen(port: number) {
      return new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        if (!server.listening) return resolve();
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

export function assertClean403(res: Response, bodyText: string) {
  assert.equal(res.status, 403);
  assert.equal(bodyText, '{"error":"operator_authorization_required"}');
  for (const name of res.headers.keys()) {
    assert(
      !name.toLowerCase().startsWith("x-pirate-session-"),
      `403 must not expose session metadata header: ${name}`,
    );
  }
}

export async function pairBrowser(origin: string, code: string) {
  return fetch(origin + "/pair", {
    method: "POST",
    redirect: "manual",
    headers: { Origin: origin },
    body: new URLSearchParams({ code }),
    signal: AbortSignal.timeout(BOUNDED_WAIT_MS),
  });
}

const wire = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? String(v) : v)));

export async function createPairedWizardHarness(
  t: test.TestContext,
  options: { applyReturnsStarting?: boolean } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "wizard-pairing-inflight-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const wizardDir = join(root, "wizard");
  const dnsDir = join(root, "dns");
  const nonceDir = join(root, "nonces");
  const distDir = join(root, "dist");
  await mkdir(wizardDir, { mode: 0o700 });
  await mkdir(dnsDir, { mode: 0o700 });
  await mkdir(nonceDir, { mode: 0o700 });
  await mkdir(distDir, { mode: 0o700 });
  await writeFile(join(distDir, "index.html"), "<html>pairing inflight test</html>");

  const { clock, advance } = createManualClock();
  const base = await wizardInputs();
  const policy = {
    ...base.policy,
    inviteMaxSeconds: 3600,
    challengeSeconds: 1800,
  };

  const counts = {
    pins: 0,
    hostedPrepare: 0,
    hostedRedeem: 0,
    hostedStatus: 0,
    installPrepare: 0,
    installApply: 0,
    installStatus: 0,
  };

  let prepareGate: ReturnType<typeof createGate> | null = null;
  let applyGate: ReturnType<typeof createGate> | null = null;
  let redeemGate: ReturnType<typeof createGate> | null = null;

  let currentPrepared: {
    enrollmentId: Hex;
    profile: HostedEnrollmentStatus["profile"];
    uri: string;
    communityId: Hex;
    installationId: Hex;
  } | null = null;
  let registered = false;
  let installPlan: LinuxWeb2PlanSummary | null = null;
  let installRunning = false;

  const txtRecords = new Map<string, string[]>();
  const dns = await createWeb2DnsSetup({
    directory: dnsDir,
    serverIpv4: "203.0.113.10",
    resolver: {
      async resolveTxt(name: string) {
        const values = txtRecords.get(name);
        if (!values) throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
        return values.map((v) => [v]);
      },
      async resolve4(name: string) {
        if (name === "community.example.com") return ["203.0.113.10"];
        throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
      },
      async resolve6() {
        throw Object.assign(new Error("ENODATA"), { code: "ENODATA" });
      },
    },
  });

  const speechCredential: CommunitySpeechCredential = {
    async status() {
      const checkedAt = Math.floor(clock.now() / 1000);
      return {
        generation: 1,
        savedAt: checkedAt,
        check: { responseSha256: "a".repeat(64), checkedAt },
        observation: { outcome: "ok", checkedAt },
        definitiveObservation: { outcome: "ok", checkedAt },
      };
    },
    async checkAndSave() {
      assert.fail("unexpected speech checkAndSave");
    },
    async reconcile() {
      assert.fail("unexpected speech reconcile");
    },
    async recheckActive() {
      assert.fail("unexpected speech recheckActive");
    },
    async useApiKey() {
      assert.fail("unexpected speech useApiKey");
    },
    lastVerifiedAt() {
      return 0;
    },
    async activeGeneration() {
      return 1;
    },
    dispose() {},
  };

  const installation: LinuxWeb2Installation = {
    async prepare(value) {
      counts.installPrepare += 1;
      const draft = value as LinuxWeb2Draft;
      const planId = `plan-${counts.installPrepare}`;
      const plan: LinuxWeb2PlanSummary = {
        planId,
        planDigest: "a".repeat(64),
        installationId: base.hostInstallationId!,
        binding: {
          generation: 1,
          planId,
          durableScope: "1".repeat(64),
          releaseArtifactDigest: h("b"),
          releaseSourceDigest: h("c"),
          targetDigest: "d".repeat(64),
          hostFingerprint: "e".repeat(64),
        },
        summary: {
          communityId: draft.enrollment.communityId,
          origin: draft.origin,
          name: draft.name,
          controller: draft.configuration.controller,
          publisher: draft.configuration.publisher,
          registrationTransaction: null,
          verifiedListing: false,
          namesEnabled: false,
          learningEnabled: false,
          danceEnabled: false,
        },
      };
      installPlan = plan;
      return plan;
    },
    async apply(selection) {
      counts.installApply += 1;
      assert(installPlan && selection.planId === installPlan.planId);
      if (applyGate) {
        const gate = applyGate;
        applyGate = null;
        await gate.wait();
      }
      installRunning = true;
      return {
        planId: installPlan.planId,
        planDigest: installPlan.planDigest,
        installationId: installPlan.installationId,
        state: options.applyReturnsStarting ? "starting" : "running",
      };
    },
    async status(selection) {
      counts.installStatus += 1;
      assert(installPlan && selection.planId === installPlan.planId);
      return {
        planId: installPlan.planId,
        planDigest: installPlan.planDigest,
        installationId: installPlan.installationId,
        state: installRunning ? "running" : "prepared",
      };
    },
    async close() {},
  };

  function statusPayload(): HostedEnrollmentStatus {
    assert(currentPrepared);
    return {
      schema: "pirate.hosted-enrollment-status/1",
      enrollmentId: currentPrepared.enrollmentId,
      communityId: currentPrepared.communityId,
      installationId: currentPrepared.installationId,
      profile: currentPrepared.profile,
      configurationUri: currentPrepared.uri,
      operations: registered
        ? [
            {
              kind: "registration",
              state: "consumed",
              transactionHash: h("9"),
              receipt: { blockNumber: "1", status: "success" },
            },
          ]
        : [],
    };
  }

  const transport: typeof fetch = async (inputUrl, init) => {
    const pathname = new URL(String(inputUrl)).pathname;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    if (pathname === "/prepare") {
      counts.hostedPrepare += 1;
      if (prepareGate) {
        const gate = prepareGate;
        prepareGate = null;
        await gate.wait();
      }
      const plan = prepareWeb2Registration(
        parseWeb2ProfileDocument(body.profile),
        body.config,
        String(body.uri),
        policy.registrar,
        BigInt(policy.registrarRevision),
      );
      const enrollmentId = hashText(`hosted-enrollment:${plan.commitment}`);
      const expiresAt = Math.floor(clock.now() / 1000) + policy.challengeSeconds;
      const enrollment = {
        schema: "pirate.hosted-enrollment/1" as const,
        id: enrollmentId,
        inviteId: null,
        allowanceId: null,
        expiresAt,
        policyHash: policyHash(policy),
        noticeSha256: policy.noticeSha256,
        plan,
      };
      const typedData = wire(enrollmentTypedData(enrollment));
      currentPrepared = {
        enrollmentId,
        profile: body.profile as HostedEnrollmentStatus["profile"],
        uri: plan.uri,
        communityId: plan.profile.communityId,
        installationId: plan.profile.installationId,
      };
      return Response.json({
        schema: "pirate.hosted-enrollment/1",
        enrollmentId,
        expiresAt,
        typedData,
      });
    }
    if (pathname === "/redeem") {
      counts.hostedRedeem += 1;
      if (redeemGate) {
        const gate = redeemGate;
        redeemGate = null;
        await gate.wait();
      }
      registered = true;
      return Response.json(statusPayload());
    }
    if (pathname === "/status") {
      counts.hostedStatus += 1;
      return Response.json(statusPayload());
    }
    if (pathname === "/readiness")
      return Response.json({ schema: "pirate.hosted-enrollment-readiness/1", enrollmentId: body.enrollmentId, registration: "open" });
    assert.fail(`unexpected hosted path: ${pathname}`);
  };

  const [frontPort, innerPort] = await availablePorts(2) as [number, number];
  const initialSecret = randomBytes(32);
  const initialCode = initialSecret.toString("base64url");

  const paired = await startPairedOperator({
    installationId: base.hostInstallationId!,
    frontPort,
    innerPort,
    setup: "linux-web2",
    pairingSecret: initialSecret,
    pairingNonceDirectory: nonceDir,
    clock,
    assertHeld: async () => {},
    createRuntime: (authorization) =>
      createWeb2WizardRuntime({
        ...base,
        policy,
        directory: wizardDir,
        dist: distDir,
        dns,
        speechCredential,
        installation,
        publisherProof: {
          selected: async () => ({
            address: PUBLISHER.address.toLowerCase() as Address,
            custodyBindingDigest: h("7"),
          }),
          signEnrollment: async () => {
            assert.fail("unexpected publisher signature");
          },
        },
        pinConfiguration: async () => {
          counts.pins += 1;
        },
        transport,
        clock: () => Math.floor(clock.now() / 1000),
        authorization,
        custody: { assertHeld: async () => {} },
      }),
  });
  t.after(() => paired.close());

  let cookie = "";
  let csrf = "";

  async function pairWith(code: string) {
    const reply = await pairBrowser(paired.origin, code);
    assert.equal(reply.status, 303);
    cookie = reply.headers.get("set-cookie")!.split(";")[0]!;
    const state = await fetch(paired.origin + "/api/web2/state", {
      headers: { Cookie: cookie },
      signal: AbortSignal.timeout(BOUNDED_WAIT_MS),
    });
    assert.equal(state.status, 200);
    const json = (await state.json()) as { csrf: string; view: Record<string, unknown> };
    csrf = json.csrf;
    return json.view;
  }

  async function postRaw(action: string, payload: Record<string, unknown>, revision: number) {
    const res = await fetch(`${paired.origin}/api/web2/${action}`, {
      method: "POST",
      headers: {
        Origin: paired.origin,
        Cookie: cookie,
        "Content-Type": "application/json",
        "x-wizard-token": csrf,
      },
      body: JSON.stringify({ revision, ...payload }),
      signal: AbortSignal.timeout(BOUNDED_WAIT_MS),
    });
    const text = await res.text();
    return { res, status: res.status, text, json: JSON.parse(text) as Record<string, unknown> };
  }

  async function send(action: string, payload: Record<string, unknown>, revision: number) {
    const out = await postRaw(action, payload, revision);
    assert.equal(out.status, 200, `${action} failed with ${out.status}: ${out.text}`);
    csrf = String(out.json.csrf);
    return out.json.view as Record<string, unknown>;
  }

  async function signTyped(typedData: unknown): Promise<Hex> {
    const td = typedData as {
      domain: Record<string, unknown>;
      types: Record<string, Array<{ name: string; type: string }>>;
      primaryType: string;
      message: Record<string, unknown>;
    };
    const types = Object.fromEntries(
      Object.entries(td.types).filter(([key]) => key !== "EIP712Domain"),
    );
    return CONTROLLER.signTypedData({
      domain: td.domain,
      types,
      primaryType: td.primaryType,
      message: td.message,
    } as Parameters<typeof CONTROLLER.signTypedData>[0]);
  }

  async function readJournal(): Promise<Journal> {
    return JSON.parse(await readFile(join(wizardDir, "web2-wizard-original.json"), "utf8")) as Journal;
  }

  let view = await pairWith(initialCode);
  view = await send(
    "dns-select",
    { hostname: "community.example.com", name: "Pairing Pilot" },
    Number(view.revision),
  );
  const dnsState = view.dns as { challenge: { txtName: string; value: string } };
  txtRecords.set(dnsState.challenge.txtName, [dnsState.challenge.value]);
  view = await send("dns-check", {}, Number(view.revision));

  return {
    paired,
    advance,
    counts,
    view,
    pairWith,
    send,
    postRaw,
    signTyped,
    readJournal,
    setPrepareGate(gate: ReturnType<typeof createGate>) {
      prepareGate = gate;
    },
    setApplyGate(gate: ReturnType<typeof createGate>) {
      applyGate = gate;
    },
    setRedeemGate(gate: ReturnType<typeof createGate>) {
      redeemGate = gate;
    },
  };
}
