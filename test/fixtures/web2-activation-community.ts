// The real Wizard setup and its saved journal over a simulated RPC, registrar
// and installer.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
  createPublicClient,
  custom,
  encodeFunctionData,
  type Hex,
  type PublicClient,
} from "viem";
import { createWeb2DnsSetup } from "../../apps/community-wizard/server/web2-dns-setup.ts";
import { createWeb2Setup, type Web2SetupInputs } from "../../apps/community-wizard/server/web2-setup.ts";
import type { CommunityMediaStorage } from "../../deploy/linux/community-media-storage.ts";
import type { CommunitySpeechCredential } from "../../deploy/linux/community-speech-credential.ts";
import type { Web2PrivatePracticePolicySelection } from "../../deploy/linux/web2-private-practice-release.ts";
import { hashText } from "../../packages/community/common.ts";
import { directoryV3Runtime } from "../../packages/community/generated/directory-v3.ts";
import { enrollmentTypedData, policyHash } from "../../packages/community/hosted-enrollment.ts";
import { directoryInstanceId } from "../../packages/community/shared-identity.ts";
import { parseWeb2ProfileDocument } from "../../packages/community/web2-directory.ts";
import { prepareWeb2Registration } from "../../packages/community/web2-registration-chain.ts";
import type { LinuxWeb2Draft, LinuxWeb2PlanSummary } from "../../packages/community-setup/linux-web2-profile.ts";
import type { StateWriterConflict } from "../../packages/community-setup/state-writer-conflicts.ts";
import { danceVerdictsAbi } from "../../packages/dance-chain/v2/abi.ts";
import { a, h } from "./web2-directory.ts";
import { wizardInputs } from "./web2-wizard-inputs.ts";

const KEY = h("d"),
  CONTROLLER = a("4"),
  PUBLISHER = a("5"),
  NOW = 1_800_000_000,
  LINK_CALL = encodeFunctionData({ abi: danceVerdictsAbi, functionName: "learningRecords" });
export const EXPECTED = directoryInstanceId(6343, KEY),
  OTHER = directoryInstanceId(6343, h("c")),
  LEARNING = a("7"),
  DANCE = a("8"),
  SIGNATURE = `0x${"11".repeat(65)}` as Hex,
  SAFE = "0x64",
  SIGNING_ORIGIN = "https://signing.example";
export const selection = { controller: CONTROLLER, publisher: PUBLISHER, noticeAccepted: true };
export const approval = { planId: "plan-1", planDigest: "a".repeat(64), approved: true };
/** A saved storage key, which the fresh Wizard needs before its wallet page. */
export const savedStorage = {
  status: async () => ({
    generation: 1,
    savedAt: NOW,
    check: { pinCount: 0, checkedAt: NOW },
    observation: { outcome: "ok", checkedAt: NOW, pinCount: 0 },
  }),
} as unknown as CommunityMediaStorage;

export interface ChainState {
  stalledSafe?: boolean;
  learning: Hex;
  dance: Hex;
  link: Hex;
  fault?:
    | "offline"
    | "chain"
    | "stale"
    | "reorg"
    | "directory"
    | "no-contract"
    | "no-getter"
    | "getter-reverts"
    | "call-fails";
}
export function rpc(initial: Partial<ChainState> = {}) {
  const state: ChainState = { learning: EXPECTED, dance: EXPECTED, link: LEARNING, ...initial };
  const reads: Array<[to: string, block: string]> = [];
  let requests = 0,
    blockReads = 0;
  const client = createPublicClient({
    cacheTime: 0,
    transport: custom(
      {
        async request({ method, params }) {
          requests++;
          const { fault } = state;
          if (fault === "offline") throw new Error("simulated outage");
          if (method === "eth_chainId") return fault === "chain" ? "0x1" : "0x18c7";
          if (method === "eth_getCode") {
            const target = String(params[0]).toLowerCase();
            if (target === LEARNING || target === DANCE)
              return fault === "no-contract" ? "0x" : "0x6000";
            return fault === "directory" ? "0x6000" : directoryV3Runtime;
          }
          if (method === "eth_getBlockByNumber")
            return {
              number: SAFE,
              hash: fault === "reorg" && blockReads++ > 0 ? h("b") : h("a"),
              parentHash: h("9"),
              timestamp: "0x" + (NOW - (fault === "stale" || (state.stalledSafe && params[0] === "safe") ? 601 : 5)).toString(16),
              transactions: [],
            };
          assert.equal(method, "eth_call");
          const to = String(params[0].to).toLowerCase();
          reads.push([to, String(params[1])]);
          if (fault === "no-getter") return "0x";
          if (fault === "getter-reverts")
            throw Object.assign(new Error("execution reverted"), { code: 3, data: "0x" });
          if (fault === "call-fails")
            throw Object.assign(new Error("upstream unavailable"), { code: -32603 });
          if (to === LEARNING) return state.learning;
          assert.equal(to, DANCE);
          return params[0].data === LINK_CALL
            ? `0x${"0".repeat(24)}${state.link.slice(2)}`
            : state.dance;
        },
      },
      { retryCount: 0 },
    ),
  }) as PublicClient;
  return { client, reads, state, requests: () => requests };
}

export const learningOnly = {
  schema: "pirate.web2-private-practice-policy/1",
  learning: { study: true, karaoke: false, contract: LEARNING },
} as unknown as Web2PrivatePracticePolicySelection;
export const pair = {
  ...learningOnly,
  dance: {
    policy: { configurationRevision: 2 },
    source: {
      domain: { chainId: "6343", verifier: DANCE, communityId: EXPECTED },
      pin: { learningRecords: LEARNING },
    },
  },
} as unknown as Web2PrivatePracticePolicySelection;

const wire = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? String(v) : v)));

/** One host directory that can be reopened, as a service restart does. */
export async function host(t: TestContext, firstActivation?: () => Promise<boolean>) {
  const root = await mkdtemp(join(tmpdir(), "web2-activation-community-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "wizard"),
    dnsDirectory = join(root, "dns");
  await mkdir(directory, { mode: 0o700 });
  await mkdir(dnsDirectory, { mode: 0o700 });
  let txt = "";
  const dns = await createWeb2DnsSetup({
    directory: dnsDirectory,
    serverIpv4: "203.0.113.10",
    resolver: {
      resolveTxt: async () => [[txt]],
      resolve4: async () => ["203.0.113.10"],
      resolve6: async () => [],
    },
  });
  await dns.select({ name: "Gate test", hostname: "community.example.com" });
  txt = dns.snapshot().challenge!.value;
  await dns.check();

  const base = await wizardInputs();
  const service = {
    /** Null loses the reply, as a dropped connection would. */
    registration: null as "dispatched" | "consumed" | null,
    applyFails: false,
    /** The installer refuses with this assertion, as the controller does. */
    applyRefusal: undefined as string | undefined,
    onApply: () => {},
    hostedRequests: 0,
    probes: 0,
    /** Other containers that use the community's storage. */
    stateWriters: [] as StateWriterConflict[],
  };
  let identity: Record<string, unknown> = {};
  const transport: typeof fetch = async (url, init) => {
    service.hostedRequests++;
    const path = new URL(String(url)).pathname,
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (path === "/prepare") {
      const plan = prepareWeb2Registration(
        parseWeb2ProfileDocument(body.profile),
        body.config,
        String(body.uri),
        base.policy.registrar,
        BigInt(base.policy.registrarRevision),
      );
      const enrollment = {
        schema: "pirate.hosted-enrollment/1" as const,
        id: hashText(`hosted-enrollment:${plan.commitment}`),
        inviteId: null,
        allowanceId: null,
        expiresAt: NOW + base.policy.challengeSeconds,
        policyHash: policyHash(base.policy),
        noticeSha256: base.policy.noticeSha256,
        plan,
      };
      identity = {
        enrollmentId: enrollment.id,
        communityId: plan.profile.communityId,
        installationId: plan.profile.installationId,
        profile: body.profile,
        configurationUri: plan.uri,
      };
      return Response.json({
        schema: enrollment.schema,
        enrollmentId: enrollment.id,
        expiresAt: enrollment.expiresAt,
        typedData: wire(enrollmentTypedData(enrollment)),
      });
    }
    if (path === "/readiness")
      return Response.json({ schema: "pirate.hosted-enrollment-readiness/1", enrollmentId: body.enrollmentId, registration: "open" });
    assert(path === "/redeem" || path === "/status", `unexpected hosted path ${path}`);
    if (service.registration === null) throw new Error("simulated lost reply");
    return Response.json({
      schema: "pirate.hosted-enrollment-status/1",
      ...identity,
      operations: [
        { kind: "registration", state: service.registration, transactionHash: h("9"), receipt: null },
      ],
    });
  };
  let plan: LinuxWeb2PlanSummary | undefined;
  const observed = () => ({
    planId: plan!.planId,
    planDigest: plan!.planDigest,
    installationId: plan!.installationId,
    state: "running" as const,
  });

  async function open(
    chain: ReturnType<typeof rpc>,
    template: Web2PrivatePracticePolicySelection | undefined = pair,
    overrides: Partial<Web2SetupInputs> = {},
  ) {
    const inputs: Web2SetupInputs = {
      ...base,
      dns,
      transport,
      clock: () => NOW,
      preassignedCommunityKey: KEY,
      checkCommunityUnregistered: async () => {},
      signingOrigin: SIGNING_ORIGIN,
      checkSigningOrigin: async () => {
        service.probes++;
      },
      pinConfiguration: async () => {},
      publisherProof: {
        selected: async () => ({ address: PUBLISHER, custodyBindingDigest: h("7") }),
        signEnrollment: async () => assert.fail("unexpected publisher signature"),
      },
      speechCredential: {
        status: async () => ({
          generation: 1,
          savedAt: NOW,
          check: { responseSha256: "a".repeat(64), checkedAt: NOW },
          observation: { outcome: "ok", checkedAt: NOW },
          definitiveObservation: { outcome: "ok", checkedAt: NOW },
        }),
      } as unknown as CommunitySpeechCredential,
      installation: {
        stateWriterConflicts: async () => service.stateWriters,
        async prepare(value) {
          const draft = value as LinuxWeb2Draft,
            planId = "plan-1";
          plan = {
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
          return plan;
        },
        async apply() {
          service.onApply();
          if (service.applyFails) throw new Error("simulated interruption");
          assert(!service.applyRefusal, service.applyRefusal);
          return observed();
        },
        status: async () => observed(),
        close: async () => {},
      },
      activation: {
        ...(firstActivation && { firstActivation }),
        template,
        chain: {
          client: chain.client,
          now: () => BigInt(NOW),
          send: async () => assert.fail("unexpected content read"),
          maxSafeBlockAgeSeconds: 600n,
          deployment: {
            ...base.policy.deployment,
            deploymentBlock: String(base.policy.deployment.deploymentBlock),
          },
          registrar: base.policy.registrar,
          registrarRevision: 3n,
        },
        activate: async () => assert.fail("unexpected activation"),
      },
      ...overrides,
    };
    const setup = await createWeb2Setup(directory, inputs);
    return {
      setup,
      view: () => setup.snapshot(),
      send: (action: string, body: Record<string, unknown> = {}) =>
        setup.send(action, { ...body, revision: setup.snapshot().revision }),
      preflight: () =>
        setup.send("signing-preflight", { openerOrigin: "http://127.0.0.1:4173" }),
    };
  }
  return { open, service };
}
