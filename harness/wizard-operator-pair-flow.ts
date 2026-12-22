import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { WEB2_STALE_SAFE_MAX_WAIT_MS } from "../deploy/linux/web2-provisioning-preflight.ts";
import type { DriverBrowserSession } from "./wizard-driver-flow.ts";
import { activationIdle, driverHandoffs, verifiedDomain } from "./wizard-driver-handoff.ts";
import {
  checkHazardState,
  classifyInitialState,
  parseDriverInput,
  type DriverStep,
  type PairedStateSnapshot,
} from "./wizard-driver-protocol.ts";
import {
  expectedWrites,
  OperatorRefusal,
  type OperatorReason,
  type OperatorSession,
  type OperatorWrite,
} from "./wizard-operator-pair-browser.ts";
import { digest, readStoppedRun, recordSetup, recordWrite, type QuestionEvent } from "./wizard-operator-pair-record.ts";

export type OperatorEvent =
  | { event: "progress"; step: DriverStep }
  | { event: "hold"; step: "dns"; checkpoint: string }
  | QuestionEvent
  | { event: "ready"; step: "connect_wallet" }
  | { event: "drive"; step: "drive"; outcome: "completed" | "stopped"; code: string }
  | { event: "blocked"; step: DriverStep; reason: OperatorReason }
  | { event: "kept"; step: "sitting"; reason: OperatorReason }
  | { event: "closed"; step: "finish" };

const FIELDS = ["pairingCode", "communityName", "domain", "handoffDirectory", "signingOrigin",
  "filebaseKey", "elevenLabsKey"] as const;
export type OperatorInput = Record<(typeof FIELDS)[number], string>;

/** Exactly the private fields above, checked by the stock parser's bounds. */
export function parseOperatorInput(raw: string): OperatorInput {
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (!isDeepStrictEqual(Object.keys(value).sort(), [...FIELDS].sort())) throw Error();
    const { signingOrigin, ...rest } = value;
    const parsed = parseDriverInput(JSON.stringify({ ...rest, mode: "fresh" }));
    const domain = parsed.domain!.toLowerCase();
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain) || domain.endsWith(".eth")) throw Error();
    if (typeof signingOrigin !== "string" || !signingOrigin.startsWith("https://") ||
        new URL(signingOrigin).origin !== signingOrigin) throw Error();
    return { pairingCode: parsed.pairingCode, communityName: parsed.communityName!, domain, signingOrigin,
      handoffDirectory: parsed.handoffDirectory!, filebaseKey: parsed.filebaseKey!, elevenLabsKey: parsed.elevenLabsKey! };
  } catch {
    // Parser errors can quote the input.
    throw new OperatorRefusal("invalid_stdin");
  }
}

type View = Record<string, any>;

// How far setup has progressed. Each stage includes all earlier stages.
const FRESH = 0, NAMED = 1, STORED = 2, SELECTED = 3, VERIFIED = 4, SPOKEN = 5;

/** The stage the host shows. stateRefusal then checks every field against it. */
function savedStage(v: View): number {
  if (!v.identity?.name) return FRESH;
  if (v.mediaStorage?.state !== "saved") return NAMED;
  if (!v.dns?.selection) return STORED;
  if (v.dns.control !== "verified") return SELECTED;
  return v.speechCredential?.state !== "saved" ? VERIFIED : SPOKEN;
}

const hostIdentity = ({ csrf, view }: PairedStateSnapshot) => ({
  csrf, signingOrigin: view.signingOrigin, serverPublisher: view.serverPublisher, policy: view.policy,
  notice: view.notice, installationAvailable: view.installationAvailable,
});

/** The setup must be idle, belong to the first host and hold only this run's inputs. */
function stateRefusal(current: PairedStateSnapshot, first: PairedStateSnapshot, input: OperatorInput,
  stage: number, revision: number): OperatorReason | null {
  const v = current.view as View;
  // Every stock refusal applies, including funding_required for either role.
  const classified = classifyInitialState(v, "fresh");
  if (classified) return classified;
  // The stock classifier accepts a missing amount. This tool needs both zeros.
  if (v.fundingAvailable !== false || v.policy?.controllerInitialWei !== "0" || v.policy?.publisherInitialWei !== "0")
    return "funding_required";
  const hazard = checkHazardState(v, null, false);
  if (hazard) return hazard;
  if (v.policy.chainId !== 6343 || !v.serverPublisher || v.controllerAuthorized !== false ||
      v.fundingAuthorized !== false || v.installationAvailable !== true || !activationIdle(v)) return "mode_mismatch";
  if (v.signingOrigin !== input.signingOrigin || !isDeepStrictEqual(hostIdentity(current), hostIdentity(first)))
    return "identity_mismatch";
  // Saving the name is the only journal write before Connect wallet.
  if (v.revision !== revision) return "identity_mismatch";
  if ((v.identity?.name ?? null) !== (stage >= NAMED ? input.communityName : null)) return "identity_mismatch";
  if (!v.dns || !v.mediaStorage || !v.speechCredential) return "cant_continue";
  if (stage < SELECTED ? v.dns.selection !== null
    : v.dns.selection?.hostname !== input.domain || v.dns.selection.name !== input.communityName)
    return "identity_mismatch";
  if (stage >= VERIFIED && !verifiedDomain(v.dns, input.domain, input.communityName)) return "dns_not_verified";
  if ((v.mediaStorage.state === "saved") !== (stage >= STORED) ||
      (v.speechCredential.state === "saved") !== (stage >= SPOKEN)) return "identity_mismatch";
  return null;
}

export interface OperatorFlowOptions {
  origin: string;
  input: OperatorInput;
  session: OperatorSession;
  emit: (event: OperatorEvent) => void;
  /** Must return only when the second full preflight is green and recorded. */
  secondPreflight: (session: OperatorSession) => Promise<void>;
  /** The handoff directory of a stopped run on this host. Omit for a fresh setup. */
  resumeDirectory?: string;
  stepTimeoutMs?: number;
  /** How long the wallet page may wait for a fresh safe block. The stock preflight's limit if omitted. */
  connectTimeoutMs?: number;
  handoffTimeoutMs?: number;
  pollIntervalMs?: number;
}

/** Returns null once the owner controls the page, otherwise the refusal it emitted. */
export async function runOperatorPairFlow(options: OperatorFlowOptions): Promise<OperatorReason | null> {
  const { origin, input, session, emit, resumeDirectory, stepTimeoutMs = 60_000,
    connectTimeoutMs = WEB2_STALE_SAFE_MAX_WAIT_MS, pollIntervalMs = 250 } = options;
  let step: DriverStep = "startup";
  let first: PairedStateSnapshot | undefined;
  let revision = 0;

  const enter = (next: DriverStep) => {
    step = next;
    emit({ event: "progress", step });
  };
  const handoff = <T>(work: Promise<T>) =>
    work.catch((): never => { throw new OperatorRefusal("handoff_unverified"); });
  async function read(): Promise<PairedStateSnapshot> {
    const state = await session.readState();
    if (!state.ok)
      throw new OperatorRefusal(state.status === 401 || state.status === 403 ? "session_ended" : "connection_lost");
    return state.snapshot;
  }

  const request = digest({ name: input.communityName, domain: input.domain, signingOrigin: input.signingOrigin });
  let stopped: Awaited<ReturnType<typeof readStoppedRun>> | undefined;
  /** Reads where setup stands, once, and proves that this tool left it there. */
  async function begin(): Promise<number> {
    const snapshot = await read();
    const v = snapshot.view as View;
    const { csrf: _session, ...lasting } = hostIdentity(snapshot);
    const host = digest(lasting);
    // Without a stopped run only an untouched setup is accepted.
    const at = stopped ? savedStage(v) : FRESH;
    if (stopped && (stopped.host !== host || at > stopped.reached || v.identity?.images))
      throw new OperatorRefusal("identity_mismatch");
    first = snapshot;
    revision = v.revision;
    const reason = Number.isSafeInteger(v.revision) ? stateRefusal(snapshot, first, input, at, revision) : "cant_continue";
    if (reason) throw new OperatorRefusal(reason);
    await handoff(recordSetup(input.handoffDirectory, { host, request, reached: at }));
    return at;
  }
  let begun: Promise<number> | undefined;
  const started = () => (begun ??= begin());

  async function idle(stage: number): Promise<View> {
    await started();
    const snapshot = await read();
    const reason = stateRefusal(snapshot, first!, input, stage, revision);
    if (reason) throw new OperatorRefusal(reason);
    return snapshot.view;
  }
  const arm = (write: OperatorWrite, stage: number, saves?: number) => session.arm(write, async () => {
    await idle(stage);
    if (saves !== undefined) await handoff(recordWrite(input.handoffDirectory, saves));
  });
  /** The wallet page sends this check by itself, again after each stale safe block. */
  const armSigningCheck = () => session.armSigningCheck(() => idle(SPOKEN));

  async function until<T>(probe: () => Promise<T | null | false>, limit = stepTimeoutMs): Promise<T> {
    const deadline = Date.now() + limit;
    while (Date.now() < deadline) {
      session.check();
      // A document can be replaced between two reads. The next poll sees the new one.
      const found = await probe().catch((error) => {
        if (error instanceof OperatorRefusal) throw error;
        return null;
      });
      if (found) return found;
      await delay(pollIntervalMs);
    }
    throw new OperatorRefusal("step_timeout");
  }
  async function notStopped(refused: OperatorReason | null) {
    const heading = await session.heading();
    const hazard = checkHazardState({}, heading, false);
    if (hazard) throw new OperatorRefusal(hazard);
    if (refused && await session.alerted()) throw new OperatorRefusal(refused);
    return heading;
  }
  /** Pass null to wait past an alert, which then ends as step_timeout. */
  const arrive = (headings: string[], refused: OperatorReason | null = "setup_stopped") => until(async () => {
    const heading = await notStopped(refused);
    return heading !== null && headings.includes(heading) && heading;
  });

  // Reuse only the stock DNS checkpoint. Writes stay under this tool's own guard.
  const handoffs = driverHandoffs({
    origin, sound: false, promptTimeoutMs: 0, pollIntervalMs,
    stepTimeoutMs: options.handoffTimeoutMs ?? 960_000,
    input: { mode: "fresh", pairingCode: "", handoffDirectory: input.handoffDirectory,
      communityName: input.communityName, domain: input.domain },
    browser: { readState: session.readState, allowMutations() {} } as unknown as DriverBrowserSession,
    notify: async () => false,
    emit: (event) => {
      if (event.event === "hold") emit({ event: "hold", step: "dns", checkpoint: event.checkpoint! });
    },
  });

  try {
    // Check the private directories before spending the one-use code.
    await handoff(handoffs.preflight());
    if (resumeDirectory !== undefined) {
      stopped = await handoff(readStoppedRun(resumeDirectory));
      if (stopped.request !== request) throw new OperatorRefusal("identity_mismatch");
    }

    enter("pair");
    await session.open();
    if (!(await session.pairingForm())) throw new OperatorRefusal("pairing_form_unavailable");
    await session.fillPairingCode(input.pairingCode);
    input.pairingCode = "";
    session.arm("/pair");
    // A setup that was already complete opens on the wallet page and checks signing at once.
    if (stopped?.reached === SPOKEN) armSigningCheck();
    await session.click("Connect");
    await until(async () => !(await session.pairingForm()));
    const start = await started();
    await idle(start);

    if (start === FRESH) {
      enter("name");
      await arrive(["Name your community"]);
      await session.fill("Community name", input.communityName);
      arm("/api/web2/identity-save", FRESH, NAMED);
      await session.click("Continue");
      await arrive(["Connect storage"]);
      revision += 1;
    }

    if (start <= NAMED) {
      await arrive(["Connect storage"]);
      enter("storage");
      await session.fill("Filebase key", input.filebaseKey);
      arm("/api/web2/storage-save", NAMED, STORED);
      await session.click("Save");
    }
    input.filebaseKey = "";

    if (start <= STORED) {
      const addresses = await arrive(["Addresses", "Domains"], start <= NAMED ? "storage_rejected" : "setup_stopped");
      enter("add_domain");
      await session.click(addresses === "Domains" ? "Add Web2 domain" : "Add domain");
      await arrive(["Add a domain"]);
      await session.fill("Domain", input.domain);
      arm("/api/web2/dns-select", STORED, SELECTED);
      await session.click("Continue");
    }

    if (start <= SELECTED) {
      // After an earlier failed check the records page opens with its alert showing.
      const recheck = start === SELECTED;
      await arrive(["Connect your domain"], recheck ? null : "setup_stopped");
      enter("domain_records");
      const pending = await idle(SELECTED);
      await handoff(handoffs.dns(pending));
      arm("/api/web2/dns-check", SELECTED, VERIFIED);
      await session.click("Check");
      await arrive(["Addresses", "Domains"], recheck ? null : "dns_not_verified");
      const { dns } = await idle(VERIFIED);
      if (dns.challenge.value !== pending.dns.challenge.value || dns.serverIpv4 !== pending.dns.serverIpv4)
        throw new OperatorRefusal("dns_not_verified");
      await session.click("Continue");
    }

    if (start <= VERIFIED) {
      await arrive(["Connect speech"]);
      enter("speech");
      await session.fill("ElevenLabs key", input.elevenLabsKey);
      arm("/api/web2/speech-save", VERIFIED, SPOKEN);
      armSigningCheck();
      await session.click("Save");
    }
    input.elevenLabsKey = "";
    await arrive(["Connect your wallet"], start <= VERIFIED ? "speech_rejected" : "setup_stopped");

    enter("connect_wallet");
    const connectReady = async () => {
      const heading = await notStopped("signing_unavailable");
      return heading === "Connect your wallet" && (await session.connectReady());
    };
    // The button appears only after a successful check, and that success also ends the permission to repeat it.
    await until(connectReady, connectTimeoutMs);
    await idle(SPOKEN);
    // Both keys are saved only now, so this is the first moment it can be fully green.
    await options.secondPreflight(session);
    session.check();
    await idle(SPOKEN);
    if (!(await connectReady())) throw new OperatorRefusal("signing_unavailable");
    await session.release(expectedWrites(start));
    // Nothing below this line may touch the page.
    emit({ event: "ready", step: "connect_wallet" });
    return null;
  } catch (error) {
    const reason = error instanceof OperatorRefusal ? error.reason : "runtime_error";
    emit({ event: "blocked", step, reason });
    return reason;
  }
}
