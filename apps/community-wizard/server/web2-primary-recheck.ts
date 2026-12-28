import { canonical, exact, hashJson, insist, integer, object, publicId } from "../../../packages/community/common.ts";
import { signature } from "../../../packages/community/hosted-enrollment.ts";
import type { PrimaryRecheckRequest } from "../../../packages/community-setup/primary-registrar.ts";
import type { createHostedEnrollmentClient } from "../../../packages/community-setup/hosted-enrollment-client.ts";
import {
  primaryRecheckFile, primarySequence, requireCanonicalTrust, type PrimaryIdentity,
} from "../../../deploy/linux/primary-admission.ts";
import type { PublicIngress } from "../../../deploy/linux/public-ingress.ts";
import type { Journal } from "./web2-journal.ts";

type Message = PrimaryRecheckRequest["message"];
type Prompt = "required" | "expired" | "unauthorized" | "outdated";
type Waiting = "waiting" | "unavailable" | "refused" | "checking";
type Saved = {
  binding: string;
  sequence: number;
  state: Waiting | Prompt | "unsent";
  request: PrimaryRecheckRequest | null;
  retryAt: number;
  newest: number;
};
export interface PrimaryRecheckView {
  ipv4: string;
  /** The .eth page names this server too. */
  phones?: true;
  state: Prompt | Waiting | "opening";
  challenge: ReturnType<typeof typed> | null;
}

function typed(profile: NonNullable<Journal["plan"]>["profile"], message: Message) {
  return {
    domain: { name: "Pirate Handshake Primary", version: "1", chainId: profile.chainId, verifyingContract: profile.directory },
    primaryType: "PrimaryRecheck",
    types: { PrimaryRecheck: [
      { name: "origin", type: "string" },
      { name: "communityId", type: "bytes32" },
      { name: "installationId", type: "bytes32" },
      { name: "enrollmentId", type: "bytes32" },
      { name: "hostFingerprint", type: "bytes32" },
      { name: "previousSequence", type: "uint64" },
      { name: "nonce", type: "bytes32" },
      { name: "validUntil", type: "uint64" },
    ] },
    message,
  };
}

function retryTime(value: string | null, fallback: number) {
  const now = Date.now();
  const at = value && /^[0-9]+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value ?? "");
  return Number.isSafeInteger(at) ? Math.max(now + 1000, at) : now + fallback;
}

/** This queue belongs to one local destination. Never resume the signature
 * on another address, leaf, enrollment, controller or directory. */
async function loadPrimaryRecheck(p: PublicIngress, journal: Journal, ids: PrimaryIdentity, floor: number) {
  const placement = requireCanonicalTrust(p);
  insist(placement && p.tls.kind === "hns-primary" && journal.plan && journal.request, "hns_primary_trust_unavailable");
  const { ipv4 } = placement;
  const profile = journal.plan.profile;
  const fixed = { origin: p.origin, ...ids, hostFingerprint: "0x" + placement.hostFingerprint };
  const binding = hashJson({ fixed, placement, leaf: p.tls.entrance.tlsCertSha256,
    controller: journal.request.controller, directory: profile.directory, chainId: profile.chainId });
  const file = primaryRecheckFile(p);
  let saved: Saved | undefined;
  const loaded = await file.read();
  if (loaded !== null) {
    const row = object(loaded);
    exact(row, ["binding", "sequence", "state", "request", "retryAt", "newest"]);
    const sequence = integer(row.sequence, 1, Number.MAX_SAFE_INTEGER);
    if (row.binding === binding && sequence >= floor) {
      const pending = row.request !== null;
      const states = pending ? ["unsent", "waiting", "unavailable", "refused", "checking"] : ["required", "expired", "unauthorized", "outdated"];
      insist(typeof row.state === "string" && states.includes(row.state), "invalid_primary_recheck");
      integer(row.retryAt, 0, Number.MAX_SAFE_INTEGER);
      integer(row.newest, 0, Number.MAX_SAFE_INTEGER);
      if (pending) {
        const request = object(row.request), message = object(request.message);
        exact(request, ["schema", "message", "controllerSignature"]);
        signature(request.controllerSignature);
        insist(request.schema === "pirate.hns-primary-recheck/1" &&
          typeof message.nonce === "string" && /^0x[0-9a-f]{64}$/.test(message.nonce) &&
          typeof message.validUntil === "string" && /^[1-9][0-9]{0,14}$/.test(message.validUntil) &&
          canonical(message) === canonical({ ...fixed, previousSequence: String(sequence),
            nonce: message.nonce, validUntil: message.validUntil }), "invalid_primary_recheck");
      }
      saved = loaded as Saved;
    }
  }

  return { file, binding, fixed, ipv4, profile, saved, present: loaded !== null };
}

function minimum(saved: Saved) {
  return Math.max(saved.sequence, saved.newest);
}

export async function readPrimaryRecheck(p: PublicIngress, journal: Journal, ids: PrimaryIdentity) {
  const { saved, present } = await loadPrimaryRecheck(p, journal, ids, 0);
  return { present, minimum: saved ? minimum(saved) : 0 };
}

export async function openPrimaryRecheck(p: PublicIngress, journal: Journal, ids: PrimaryIdentity,
  floor: number, now: () => number, fallback = 30000) {
  const { file, binding, fixed, ipv4, profile, saved: loaded } = await loadPrimaryRecheck(p, journal, ids, floor);
  let saved: Saved = loaded ?? { binding, sequence: floor, state: "required", request: null, retryAt: 0, newest: 0 };
  // A status can supply the right approval before there is a signed request.
  // Preserve its sequence while the returned installation is still starting.
  if (!loaded) await file.write(saved);
  let verified = false;
  let supersededNonce: string | undefined;
  let challenge: ReturnType<typeof typed> | null = null;
  let retryWritePending = false;
  async function save(next: Saved) {
    await file.write(next);
    saved = next;
    retryWritePending = false;
    challenge = null;
  }
  // A verified mismatch invalidates older work even when the disk is
  // read-only. Only this transition can take effect before its write.
  let mismatchPending = false;
  async function flushMismatch() {
    if (!mismatchPending) return;
    await file.write(saved);
    mismatchPending = false;
  }
  const shown = { ipv4, ...(p.phone && { phones: true as const }) };
  function view(): PrimaryRecheckView {
    if (saved.state === "unsent" || (!saved.request && !verified)) return { ...shown, state: "checking", challenge: null };
    if (!saved.request && (!challenge || Number(challenge.message.validUntil) <= now())) {
      challenge = typed(profile, { ...fixed, previousSequence: String(saved.sequence),
        nonce: publicId(), validUntil: String(now() + 30 * 86400) });
    }
    return { ...shown, state: saved.state, challenge };
  }
  function checkSubmission(body: Record<string, unknown>) {
    exact(body, ["nonce", "controllerSignature"]);
    insist(!saved.request && challenge && challenge.message.nonce === body.nonce &&
      Number(challenge.message.validUntil) > now(), "web2_revision_changed", 409);
    return { schema: "pirate.hns-primary-recheck/1" as const,
      message: challenge.message, controllerSignature: signature(body.controllerSignature) };
  }
  async function submit(body: Record<string, unknown>) {
    const request = checkSubmission(body);
    // Use the disk order on the very first send as well as after a restart.
    await save({ ...saved, request: JSON.parse(canonical(request)), state: "unsent", retryAt: 0 });
    verified = false;
  }
  async function prepareDispatch() {
    // A missing, invalid or stale status leaves an unsent request on disk.
    // Once dispatch is possible, a crash must be treated as a lost reply.
    if (saved.state === "unsent" && verified) await save({ ...saved, state: "waiting" });
  }
  async function mismatch(sequence: number, eligible: boolean) {
    // A status read cannot cancel an unanswered POST. Only a confirmed
    // conflict can retire that request and ask for a new signature.
    if (sequence < Math.max(saved.sequence, saved.newest)) return;
    if (saved.request && saved.state !== "checking" && saved.state !== "unsent") {
      if (sequence > Math.max(saved.sequence, saved.newest)) {
        saved = { ...saved, newest: sequence };
        mismatchPending = true;
      }
      await flushMismatch();
      return;
    }
    if (saved.state === "checking" && sequence === saved.sequence) return;
    if (sequence > saved.sequence) {
      verified = false;
      challenge = null;
      const unsent = saved.state === "unsent" ? saved.request : null;
      saved = { ...saved, state: saved.request && !unsent ? "outdated" : "required",
        sequence, request: null, retryAt: 0, newest: 0 };
      mismatchPending = true;
      if (unsent) supersededNonce = unsent.message.nonce;
    }
    await flushMismatch();
    verified = eligible;
  }
  async function deliver(client: ReturnType<typeof createHostedEnrollmentClient>, status: () => Promise<unknown>,
    receive: (ids: PrimaryIdentity, approval: unknown) => Promise<void>) {
    const { request } = saved;
    if (!request || saved.state === "unsent") return;
    if (saved.retryAt > Date.now()) {
      if (retryWritePending) {
        await file.write(saved);
        retryWritePending = false;
      }
      return;
    }
    if (saved.state !== "checking") {
      const reply = await client.recheck(request);
      if (reply.kind === "approval") {
        const sequence = primarySequence(p, ids, reply.approval);
        insist(sequence === saved.sequence + 1, "hns_primary_approval_invalid");
        // A replay can return its original approval after another move.
        if (sequence >= saved.newest) {
          await receive(ids, reply.approval);
          return;
        }
      } else if (reply.kind === "expired" || reply.kind === "unauthorized") {
        verified = false;
        await save({ ...saved, state: reply.kind, request: null, retryAt: 0 });
        await status();
        return;
      } else if (reply.kind !== "outdated") {
        // Honor the deadline immediately, even if the file is temporarily
        // unwritable. Only the timing changes before a successful write.
        saved = { ...saved, retryAt: retryTime(reply.retryAfter, fallback) };
        retryWritePending = true;
        await save({ ...saved, state: reply.kind });
        return;
      }
      // A conflict is only a hint. Wait for a signed status before asking
      // again. A matching approval goes directly through normal intake.
      const newest = reply.kind === "outdated" ? Math.max(saved.newest, reply.newest) : saved.newest;
      await save({ ...saved, state: "checking", newest, retryAt: 0 });
    }
    await status();
  }
  return {
    floor, view, submit, prepareDispatch, deliver, mismatch, flushMismatch,
    unsent: () => saved.state === "unsent",
    superseded: (nonce: unknown) => nonce === supersededNonce,
    minimum: () => minimum(saved),
    pending: () => Boolean(saved.request),
    delay: () => saved.retryAt > Date.now() ? Math.min(600000, saved.retryAt - Date.now()) : fallback,
  };
}
