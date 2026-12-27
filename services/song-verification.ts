import { CommunityError, hashJson, insist, token } from "../packages/community/common.ts";
import type { RewardVerificationProvider } from "../packages/rewards/contracts.ts";
import { SCALAR_FIELD } from "../packages/rewards/very-proof.ts";
import type { SongVerification } from "./song-engagement.ts";

const purpose = "song-engagement";
const lifetime = 120_000;
type Scope = Parameters<SongVerification>[0];

export function songEngagementScope(communityId: string) {
  return BigInt(hashJson([purpose, communityId]).slice(0, 42)).toString();
}

// Admission belongs to the trusted adapter, never to a viewer or a returned
// grant. A host must independently attest uninterrupted store custody. A copy
// (even one with valid sessions) cannot inherit the original handle's approval.
interface MembershipStore {
  database: D1Database;
  current: () => boolean;
}
const stores = new WeakMap<SongVerification, Readonly<{ database: D1Database; issuer: string }>>();
export const membershipStore = (check: SongVerification) => stores.get(check);

interface Operation {
  command: string;
  expiresAt: number;
  pending?: { id: string; launchUrl: string; challenge: string; key: Uint8Array };
  polling?: boolean;
  subject?: string;
  confirmed?: boolean;
}

/** Isolated, single-process adapter. No default provider or production binding.
 * The injected provider must independently verify this application's purpose,
 * scope and challenge. A prize intent or browser result is never an input. */
export function songVerification(
  profile: { communityId: string; purpose: string; appId: string; scope: string; enabled: () => boolean; membership?: MembershipStore },
  provider: RewardVerificationProvider,
  now = Date.now,
): SongVerification {
  const { communityId, appId, scope } = profile;
  const configured = profile.purpose === purpose && !!communityId && typeof appId === "string" &&
    /^[A-Za-z0-9_-]{1,128}$/.test(appId) && typeof provider?.open === "function" && typeof provider.subject === "function" &&
    scope === songEngagementScope(communityId) && scope !== "0";
  const operations = new Map<string, Operation>();
  const store = profile.membership;
  let retired = false;
  const available = (community: string) => {
    if (!configured || community !== communityId) return false;
    try {
      if (store && (retired || store.current() !== true)) retired = true;
      if (!retired && profile.enabled() === true) return true;
    } catch { if (store) retired = true; }
    operations.clear();
    return false;
  };
  const slot = (s: Scope) => hashJson([purpose, s.communityId, s.accountId, s.sessionHash, s.postId]);
  const active = (id: string) => {
    const op = operations.get(id);
    if (op && op.expiresAt > now()) return op;
    operations.delete(id);
  };
  const check: SongVerification = async (s, signal) => {
    const id = slot(s), op = active(id);
    if (!op?.subject || s.purpose !== purpose || !available(s.communityId) || signal.aborted) return null;
    if (s.action !== "read" && (!op.confirmed || op.command !== s.command)) return null;
    return { ...s, subject: op.subject, expiresAt: op.expiresAt,
      current: () => !signal.aborted && available(s.communityId) && active(id) === op,
      readBack: s.action === "read" ? () => { op.confirmed = true; } : undefined };
  };
  check.available = available;
  check.interact = async (s, step, signal, confirm) => {
    insist(s.purpose === purpose && s.command && available(s.communityId), "verification_unavailable", 503);
    insist(!signal.aborted, "request_cancelled", 409);
    const id = slot(s);
    let op = active(id);
    if (step === "open" && op?.command !== s.command) {
      op = { command: s.command, expiresAt: now() + lifetime };
      operations.set(id, op);
      // Bound retention even when the caller never comes back.
      const created = op;
      AbortSignal.timeout(lifetime).addEventListener("abort", () => {
        if (operations.get(id) === created) operations.delete(id);
      }, { once: true });
    } else {
      insist(op && op.command === s.command, "verification_changed", 409);
      if (step === "cancel") {
        operations.delete(id);
        return { state: "cancelled" };
      }
      insist(op.subject || (op.pending && !op.polling), "verification_pending", 409);
    }

    const invalidate = () => { if (operations.get(id) === op) operations.delete(id); };
    signal.addEventListener("abort", invalidate, { once: true });
    try {
      let opened: Operation["pending"], subject: string | null = null;
      try {
        if (step === "open" && !op.pending && !op.subject) {
          provider.assertConfigured?.();
          const challenge = BigInt("0x" + token().slice(0, 32)).toString();
          const key = crypto.getRandomValues(new Uint8Array(32));
          const launch = await provider.open(appId, scope, challenge, key, op.expiresAt);
          insist(launch.id && launch.launchUrl, "invalid_launch");
          opened = { id: launch.id, launchUrl: launch.launchUrl, challenge, key };
        } else if (step === "poll" && !op.subject) {
          op.polling = true;
          const pending = op.pending!;
          subject = await provider.subject(pending.id, pending.key, scope, pending.challenge, op.expiresAt);
          insist(subject === null || (typeof subject === "string" && /^[1-9][0-9]{0,76}$/.test(subject) &&
            BigInt(subject) < SCALAR_FIELD), "invalid_subject");
        }
      } catch {
        throw new CommunityError("verification_unavailable", 503);
      }
      await confirm();
      insist(!signal.aborted && active(id) === op && available(s.communityId), "verification_changed", 409);
      // A poll may have completed while a repeated open was confirming.
      if (op.subject) return { state: "complete" };
      if (opened) op.pending = opened;
      if (step === "open") return { state: "pending", launchUrl: op.pending!.launchUrl };
      op.polling = false;
      if (subject === null) return { state: "pending" };
      delete op.pending;
      op.subject = subject;
      return { state: "complete" };
    } catch (error) {
      invalidate();
      throw error;
    } finally {
      signal.removeEventListener("abort", invalidate);
    }
  };
  if (store) stores.set(check, Object.freeze({ database: store.database,
    issuer: hashJson(["song-membership/1", purpose, communityId, appId, scope]) }));
  return check;
}
