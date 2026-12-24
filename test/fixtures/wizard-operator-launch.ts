// A synthetic launch plan, the host states of one launch sitting and an operator
// that answers from a script. Every value is made up for the tests.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { createJSON } from "../../deploy/linux/backend-state.ts";
import type { LaunchDriveResult, runLaunchDrive } from "../../harness/wizard-operator-launch-drive.ts";
import { readLaunchPlan } from "../../harness/wizard-operator-launch-plan.ts";
import { runLaunchSitting, type SittingContext } from "../../harness/wizard-operator-launch-sitting.ts";
import { sendCode } from "../../harness/wizard-operator-pair-code.ts";
import type { OperatorEvent } from "../../harness/wizard-operator-pair-flow.ts";
import { operatorQuestions } from "../../harness/wizard-operator-pair-record.ts";
import { hashJson } from "../../packages/community/common.ts";
import { ownerAuthorizationTypedData } from "../../packages/community/owner-authorization-typed-data.ts";
import { OWNER_POLICY, OWNER_POLICY_HASH } from "../../packages/community/owner-policy.ts";
import { signer } from "./origin-signer.ts";
import { enrollmentPlan, stockChallenge } from "./wizard-operator-enrollment.ts";
import { ANSWERED, EVALUATED, ORIGIN, PUBLISHER, runAnswer, SIGNING, temporaryDirectory } from "./wizard-operator-host.ts";

export type Row = Record<string, any>;
export const SITE = "https://launch.example.test";
export const NAME = "Synthetic community";
export const HOST = "synthetic-host";
/** A public test value in the shape of a pairing code. */
export const CODE = "fixture-code".padEnd(43, "A");
const CONTROLLER = `0x${"4".repeat(40)}` as const;
// The stock code derives the enrollment and builds its whole approval message.
export const PLANNED = await enrollmentPlan({ controller: CONTROLLER, publisher: PUBLISHER }, { name: NAME, origin: SITE });
const { communityKey, communityId } = PLANNED.plan.profile;
export const issuer = signer("synthetic-host-issuer");

export const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
export const nowSeconds = () => Math.floor(Date.now() / 1000);

// Plan ---------------------------------------------------------------------

export const TRACKS = ["mix", "vocals", "instrumental"] as const;
type Track = (typeof TRACKS)[number];
/** Ten whole MP3 frames, built as in dance-song-projection.test.ts, with one byte that differs for each track. */
function mp3(tag: string) {
  const bytes = Buffer.alloc(10 * 384);
  for (let at = 0; at < bytes.length; at += 384) bytes.set([0xff, 0xfb, 0x94, 0, tag.charCodeAt(0)], at);
  return bytes;
}
export const AUDIO = Object.fromEntries(TRACKS.map((track) => [track, mp3(track)])) as Record<Track, Buffer>;
export const SONG = {
  title: "Synthetic song", lyrics: "First synthetic line\nSecond synthetic line",
  files: Object.fromEntries(TRACKS.map((track) => [track, { bytes: AUDIO[track].byteLength, sha256: sha256(AUDIO[track]) }])),
};
/** The parts of the stock preflight bundle that name an address. A change replaces a whole part. */
export const bundleFor = (origin: string, change: Row = {}) => JSON.stringify({
  wizard: { origin }, dns: { hostname: new URL(SITE).hostname }, signingHelper: { signingOrigin: SIGNING, openerOrigin: origin }, ...change,
});

/** The signed host policy as it is read from a file. An undefined change leaves the field out. */
export const policyBody = (change: Row = {}): Row => JSON.parse(JSON.stringify({
  schema: "pirate.web2-runtime-binding-policy/1", installationId: HOST, graph: { installationId: HOST }, target: { installationId: HOST },
  origin: SITE, issuedAt: 1, expiresAt: Date.now() + 86_400_000, preassignedCommunityKey: communityKey,
  publisherCustody: { keyReference: "synthetic", generation: 1, publisher: PUBLISHER }, ...change,
}));
export const planBody = (change: Row = {}, policy: Row = {}): Row => ({
  schema: "pirate.wizard-launch-plan/1", communityName: NAME, signingOrigin: SIGNING,
  trust: issuer.trust, hostPolicy: issuer.sign(policyBody(policy)), preflightBundleSha256: sha256(bundleFor(ORIGIN)), song: SONG, ...change,
});
export async function privateText(directory: string, name: string, text: string) {
  const path = join(directory, name);
  await writeFile(path, text, { mode: 0o600, flag: "wx" });
  return path;
}
export async function savedPlan(t: TestContext, body: Row = planBody()) {
  const text = JSON.stringify(body);
  return { path: await privateText(await temporaryDirectory(t), "plan.json", text), approval: sha256(text) };
}
export async function verified(t: TestContext, bundle = bundleFor(ORIGIN)) {
  const { path, approval } = await savedPlan(t, planBody({ preflightBundleSha256: sha256(bundle) }));
  return readLaunchPlan(path, approval);
}
export const filesIn = (directory: string) =>
  Object.fromEntries(TRACKS.map((track) => [track, join(directory, track + ".mp3")])) as Record<Track, string>;
export async function audioFiles(t: TestContext, change: Partial<typeof AUDIO> = {}) {
  const directory = await temporaryDirectory(t);
  for (const track of TRACKS) await writeFile(join(directory, track + ".mp3"), change[track] ?? AUDIO[track]);
  return filesIn(directory);
}

// Host ---------------------------------------------------------------------

/** The fields of a host where the owner has connected and approved nothing. */
export function connectedView(): Row {
  return {
    busy: false, phase: "prepared", fundingAvailable: false, fundingAuthorized: false, approvalExpired: false,
    controllerAuthorized: false, enrollmentStep: "approve", installationApproved: false, signingOrigin: SIGNING,
    policy: { chainId: 6343, controllerInitialWei: "0", publisherInitialWei: "0" }, serverPublisher: { address: PUBLISHER },
    selection: { name: NAME, origin: SITE, controller: CONTROLLER, publisher: PUBLISHER, communityId },
    challenge: stockChallenge(PLANNED, nowSeconds() + 2_700),
    installPlan: null, enrollment: null, observation: null, publishing: null,
    activation: { live: false, pending: false, waitingForSafeBlock: false, transactionHash: null, prepared: false, confirmedOnChain: false },
  };
}
const EXPIRES = nowSeconds() + 86_400;
/** The limits and dates the operator delivered, as the page shows them before Approval 3. */
export const deliveredTerms = (change: Row = {}): Row => ({
  schema: "pirate.owner-publishing-grant/1", communityId, communityOrigin: SITE, ownerWallet: CONTROLLER,
  policy: { version: OWNER_POLICY.version, sha256: OWNER_POLICY_HASH },
  destination: { chainId: 6343, postsContract: "0x" + "6".repeat(40), publisher: PUBLISHER },
  validFrom: 1, expiresAt: EXPIRES,
  limits: { songs: 3, pinAdds: 15, pinBytes: "67108864", recognitionRequests: 12, postFeeWei: "90000000000000" },
  sha256: "0x" + "1".repeat(64), ...change,
});
/** Publishing as web2-publishing-setup.ts saves it when the owner presses Approve. */
export function preparedPublishing(grant: Row = deliveredTerms()): Row {
  const { communityId, ownerWallet, policy, validFrom, expiresAt } = grant as any;
  const authorization = { schema: "pirate.owner-publishing-authorization/2" as const, communityId, ownerWallet, policy, validFrom, expiresAt };
  const typed = ownerAuthorizationTypedData(authorization, { schema: "pirate.community-config/4", chainId: 6343, communityId,
    directory: stockChallenge(PLANNED, nowSeconds() + 2_700).domain.verifyingContract });
  return {
    selection: { grant, selectionDigest: "0x" + "2".repeat(64) }, authorization,
    requestDigest: hashJson(JSON.parse(JSON.stringify(typed, (_key, value) => typeof value === "bigint" ? String(value) : value))),
    live: true, authorized: false, grantAttached: false, activationPending: false, attached: false, pending: false,
  };
}
/** What the owner and the host have done before each question is asked. */
const EFFECTS: Record<string, (v: Row) => void> = {
  connected: (v) => Object.assign(v, connectedView()),
  "before-install": (v) => Object.assign(v, { controllerAuthorized: true, enrollmentStep: "install", registrationService: "open",
    installPlan: { planId: "web2-" + PLANNED.id.slice(2), planDigest: "d".repeat(64), installationId: HOST } }),
  "before-delivery": (v) => Object.assign(v, { phase: "running", enrollmentStep: "registered", installationApproved: true,
    registrationService: undefined,
    observation: { state: "running" },
    enrollment: { operations: [{ kind: "registration", state: "consumed", transactionHash: "0x" + "7".repeat(64) }] } }),
  // Delivered and checked, so the page offers Approval 3 with its terms. Nothing is prepared.
  "before-publishing": (v) => Object.assign(v, { publishingDelivery: "ready", publishingTerms: deliveredTerms() }),
  "before-activation": (v) => {
    v.publishing = { ...preparedPublishing(v.publishingTerms), authorized: true, grantAttached: true, attached: true };
    delete v.publishingTerms;
    v.activation = { ...v.activation, prepared: true };
  },
  "setup-finished": (v) => { v.activation = { ...v.activation, live: true, confirmedOnChain: true }; },
};

// Operator -----------------------------------------------------------------

export interface World {
  view: Row;
  walletWindow: boolean;
  address: string;
  width: number;
  opened: string[];
  drives: Row[];
  codes: string[];
  /** The reply to a setup state read. */
  status: number;
  /** The host's own clock, when it sends one. */
  hostTime?: number;
  /** When the setup tab was locked, as the last question asked before it. */
  lockedAfter: string[];
  onLock?: () => void;
}
export const worldOf = (view: Row): World => ({ view, walletWindow: false, address: SITE + "/#/community", width: 1280,
  opened: [], drives: [], codes: [], status: 200, lockedAfter: [] });

/** The question that must be asked next, its answer, and what happens before the answer. A string is a pairing code. */
export type Step = [step: string, answer: Row | string, change?: (w: World) => unknown];

interface Asked { request: string; checkpoint: string }
type Reply = (directory: string, question: Asked, answer: Row | string) => Promise<unknown>;
const directly: Reply = (directory, { request, checkpoint }, answer) => typeof answer === "string"
  ? sendCode(directory, request, checkpoint, answer)
  : createJSON(directory, request + "-ready", { checkpoint, answer });
/** Answers as the operator does, with the real answer command. */
export const withAnswerTool: Reply = async (directory, { request, checkpoint }, answer) => {
  const at = [directory, request, checkpoint];
  assert.deepEqual(typeof answer === "string" ? await runAnswer([...at, "--code"], answer + "\n")
    : await runAnswer(at, JSON.stringify(answer)), ANSWERED);
};

const GREEN: Step = ["preflight", { firstRecorded: true, secondRecorded: true, evaluatedAtIso: EVALUATED }];

/** Answers each question from the script. Any other question is a failure. */
export function operatorScript(directory: string, steps: Step[], world: World, stop: (error: unknown) => void, reply: Reply = directly,
  /** What happens while the DNS hold waits. Its answer follows at once if omitted. */
  duringDns?: () => Promise<void>) {
  const script = [...steps];
  const events: OperatorEvent[] = [];
  const reached = new Set<string>();
  const pending: Promise<void>[] = [];
  const failures: unknown[] = [];
  let last = "";
  const fail = (error: unknown) => {
    failures.push(error);
    stop(error);
  };
  return {
    events,
    lastStep: () => last,
    emit(event: OperatorEvent) {
      events.push(event);
      if (event.event !== "hold") return;
      if (event.step === "dns") {
        const answer = () => writeFileSync(join(directory, "dns-ready.json"), JSON.stringify({ checkpoint: event.checkpoint }), { mode: 0o600 });
        if (duringDns) pending.push(duringDns().then(answer).catch(fail));
        else answer();
        return;
      }
      last = event.step;
      const next = event.step === "preflight" ? GREEN : script.shift();
      if (next?.[0] !== event.step) return fail(Error(`asked ${event.step}, expected ${next?.[0]}`));
      if (!reached.has(event.step)) EFFECTS[event.step]?.(world.view);
      reached.add(event.step);
      const [, answer, change] = next;
      pending.push((async () => {
        await change?.(world);
        await reply(directory, event, answer);
      })().catch(fail));
    },
    /** An answer can be used before its writer has finished, so wait before any cleanup. */
    async settle() {
      await Promise.all(pending);
      if (failures.length > 0) throw failures[0];
    },
    done: () => assert.deepEqual(script, [], "every scripted question must have been asked"),
  };
}

export const driveResult = (post: LaunchDriveResult["actions"]["post"], code = "completed"): LaunchDriveResult => ({
  outcome: code === "completed" ? "completed" : "stopped", code, actions: { post }, submissionId: null, postId: null,
  evidencePath: "/fixture",
});
/** Reports these results in turn. It asks the real start question first, as the drive does. */
export const simulatedDrive = (world: World, results: (LaunchDriveResult | Error)[] = []) => (async (given: Row) => {
  world.drives.push(given);
  const next = results.shift() ?? driveResult("confirmed");
  if (next instanceof Error) throw next;
  if (next.code !== "handle_prompt") await given.human.ask({}, new AbortController().signal);
  return next;
}) as unknown as typeof runLaunchDrive;

export const COMPARED = { signersCompared: true, gasBalanceWei: "50000000000000" };
export const ARMED = { enrollmentArmed: true, enrollmentId: PLANNED.id };
export const HARD_STOP = { ending: "hard_stop", ownerAgreed: true, songSettled: true, verdictSettled: true, enrollmentDisarmed: true, signedOut: false };
export const POSTED = { ending: "song_posted", ownerAgreed: true, songPublished: true, danceEnabled: false, verdictStored: false, signedOut: true };
export const SETUP: Step[] = [
  ["connected", { ownerConnected: true }],
  ["prepared", COMPARED],
  ["before-install", ARMED],
  ["before-delivery", { windowLeftOpen: true, enrollmentClosed: true }],
  ["pair-again", CODE],
  ["before-publishing", { deliveryRecorded: true, agentStartedFirst: true, termsCompared: true }],
  ["before-activation", { batchCompared: true }],
  ["setup-finished", { setupFinished: true, walletWindowsClosed: true, attachPassed: true, healthPassed: true }],
];
export const SITE_READY: Step = ["confirm-top-up", { publisherFunded: true, siteStarted: true }];
export const SIGNED_IN: Step = ["signed-in", { ownerSignedIn: true, noPromptOpen: true }];
export const START: Step = ["confirm-start",
  { intendedOwnerSignedIn: true, publisherFunded: true, noEarlierAttempt: true, handle: "names_not_configured" }];
export const toSignedIn = [...SETUP, SITE_READY, SIGNED_IN];

/** Runs the real sitting over a simulated host, second pairing, site and drive. */
export async function sit(t: TestContext, steps: Step[], options: {
  results?: (LaunchDriveResult | Error)[]; pairings?: (string | null)[]; newPage?: () => Promise<never>;
  /** Use these and the real drive in place of the simulated ones. */
  real?: { context: SittingContext; files: ReturnType<typeof filesIn> };
} = {}) {
  const plan = await verified(t);
  const { results, pairings = [], real } = options;
  const directory = await temporaryDirectory(t);
  const world = worldOf(connectedView());
  const asking = new AbortController();
  t.after(() => asking.abort());
  const script = operatorScript(directory, steps, world, (error) => asking.abort(error));
  const site = { goto: async (url: string) => { world.opened.push(url); }, isClosed: () => false, url: () => world.address,
    evaluate: async () => world.width };
  const context = { pages: () => ["setup", ...world.opened, ...(world.walletWindow ? ["wallet"] : [])],
    newPage: options.newPage ?? (async () => site) };
  await runLaunchSitting({
    plan, directory, emit: script.emit, context: real?.context ?? (context as unknown as SittingContext),
    files: real?.files ?? filesIn("/fixture"), ...(real ? {} : { drive: simulatedDrive(world, results) }),
    session: { readState: async () => world.status === 200
      ? { ok: true, snapshot: { csrf: "", view: structuredClone(world.view),
        ...(world.hostTime === undefined ? {} : { serverTimeSeconds: world.hostTime }) } }
      : { ok: false, status: world.status } },
    ...operatorQuestions({ directory, emit: script.emit, signal: asking.signal, pollIntervalMs: 1 }),
    pairing: {
      async lock() {
        world.lockedAfter.push(script.lastStep());
        world.onLock?.();
      },
      async pair(code, check) {
        world.codes.push(code);
        const reason = pairings.shift() ?? null;
        if (reason === null) world.status = 200;
        return reason ?? check();
      },
    },
  }).finally(() => script.settle());
  script.done();
  const { events } = script;
  return { plan, world, events, site, directory, rechecks: events.flatMap((e) => e.event === "recheck" ? [e.reason] : []) };
}
