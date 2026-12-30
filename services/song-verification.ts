import { CommunityError, hashJson, insist, token } from "../packages/community/common.ts";
import type { RewardVerificationProvider } from "../packages/rewards/contracts.ts";
import { SCALAR_FIELD } from "../packages/rewards/very-proof.ts";
import type { SongVerification } from "./song-engagement.ts";

const purpose = "song-engagement";
/** Time to get the app, enroll and scan. Measured provider sessions stay open past 25 minutes. */
const lifetime = 900_000;
const maxOperations = 256;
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
  accountId: string;
  command: string;
  expiresAt: number;
  timer?: ReturnType<typeof setTimeout>;
  pending?: { id: string; launchUrl: string; challenge: string; key: Uint8Array };
  inFlight?: number;
  settled?: Promise<void>;
  resolveSettled?: () => void;
  polling?: boolean;
  /** Proved by the provider, but no request has confirmed its authority since. */
  proved?: string;
  subject?: string;
  confirmed?: boolean;
  /** Handed out for a write; retired on commit or evicted before idle pending scans. */
  used?: boolean;
  retiredByUse?: boolean;
}

function raceAbort(promise: Promise<void>, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>(resolve => {
    const done = () => {
      signal.removeEventListener("abort", done);
      resolve();
    };
    signal.addEventListener("abort", done, { once: true });
    void promise.finally(done);
  });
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
  const remove = (key: string, expected?: Operation) => {
    const op = operations.get(key);
    if (!op || (expected && op !== expected)) return;
    clearTimeout(op.timer);
    operations.delete(key);
  };
  const clearAll = () => {
    for (const op of operations.values()) clearTimeout(op.timer);
    operations.clear();
  };
  const available = (community: string) => {
    if (!configured || community !== communityId) return false;
    try {
      if (store && (retired || store.current() !== true)) retired = true;
      if (!retired && profile.enabled() === true) return true;
    } catch { if (store) retired = true; }
    clearAll();
    return false;
  };
  const slot = (s: Scope) => hashJson([purpose, s.communityId, s.accountId, s.sessionHash, s.postId]);
  const active = (id: string) => {
    const op = operations.get(id);
    if (op && op.expiresAt > now()) return op;
    remove(id, op);
  };
  const check: SongVerification = async (s, signal) => {
    const id = slot(s), op = active(id);
    if (!op?.subject || s.purpose !== purpose || !available(s.communityId) || signal.aborted) return null;
    if (s.action !== "read" && (!op.confirmed || op.command !== s.command)) return null;
    if (s.action !== "read") op.used = true;
    return { ...s, subject: op.subject, expiresAt: op.expiresAt,
      current: () => !signal.aborted && available(s.communityId) &&
        (active(id) === op || (s.action !== "read" && !!op.retiredByUse && op.expiresAt > now())),
      readBack: s.action === "read" ? () => { op.confirmed = true; } : undefined,
      consumed: s.action !== "read" ? () => { op.retiredByUse = true; remove(id, op); } : undefined };
  };
  check.available = available;
  check.interact = async (s, step, signal, confirm) => {
    insist(s.purpose === purpose && s.command && available(s.communityId), "verification_unavailable", 503);
    insist(!signal.aborted, "request_cancelled", 409);
    const id = slot(s);
    let op = active(id);
    if (step === "open" && op?.command !== s.command) {
      // An opening or confirming unproved check of the same account is never discarded: wait for it to settle.
      while (true) {
        let busyOther: Operation | undefined;
        const at = now();
        for (const [key, other] of operations) {
          if (other.expiresAt <= at) { remove(key, other); continue; }
          if (other.accountId === s.accountId && !other.subject && (other.inFlight || other.polling) && other.settled) {
            busyOther = other;
            break;
          }
        }
        if (!busyOther) break;
        await raceAbort(busyOther.settled!, signal);
        insist(!signal.aborted, "request_cancelled", 409);
        insist(available(s.communityId), "verification_unavailable", 503);
        op = active(id);
        if (op?.command === s.command) break;
      }
    }
    if (step === "open" && op?.command !== s.command) {
      // Sweep expired entries and any idle unproved scan for this member.
      const at = now();
      for (const [key, other] of operations)
        if (other.expiresAt <= at ||
            (other.accountId === s.accountId && !other.subject && !other.proved && !other.inFlight && !other.polling))
          remove(key, other);
      // Bound idle/used checks to maxOperations: evict used first, then oldest idle pending.
      // Never evict opening, confirming, polling, or proved-unused entries, and never refuse a member.
      while (operations.size >= maxOperations) {
        let victim: [string, Operation] | undefined;
        for (const entry of operations) {
          const [, other] = entry;
          if (other.used && !other.inFlight && !other.polling) {
            victim = entry;
            break;
          }
        }
        if (!victim) {
          for (const entry of operations) {
            const [, other] = entry;
            if (!other.inFlight && !other.polling && !other.proved && !other.subject) {
              victim = entry;
              break;
            }
          }
        }
        if (!victim) break;
        remove(victim[0], victim[1]);
      }
      // Always clear any prior entry's timer on this slot before overwriting.
      remove(id);
      op = { accountId: s.accountId, command: s.command, expiresAt: at + lifetime };
      operations.set(id, op);
      // Bound retention with a clearable timer even when the caller never comes back.
      const created = op;
      created.timer = setTimeout(() => remove(id, created), lifetime);
      created.timer.unref?.();
    } else {
      insist(op && op.command === s.command, "verification_changed", 409);
      if (step === "cancel") {
        remove(id, op);
        return { state: "cancelled" };
      }
      insist(op.subject || (op.pending && !op.polling), "verification_pending", 409);
    }

    const held = op;
    const invalidate = () => remove(id, held);
    // Nobody has seen the link of a first opening that fails, so the next one starts again.
    // After that a lost request or an outage ends nothing: the member may be scanning.
    const opening = step === "open" && !op.pending && !op.subject;
    const asking = step === "poll" && !op.subject;
    let ended = opening;
    held.inFlight = (held.inFlight ?? 0) + 1;
    if (held.inFlight === 1) {
      const { promise, resolve } = Promise.withResolvers<void>();
      held.settled = promise;
      held.resolveSettled = resolve;
    }
    if (opening) signal.addEventListener("abort", invalidate, { once: true });
    try {
      let opened: Operation["pending"];
      try {
        if (opening) {
          provider.assertConfigured?.();
          const challenge = BigInt("0x" + token().slice(0, 32)).toString();
          const key = crypto.getRandomValues(new Uint8Array(32));
          const launch = await provider.open(appId, scope, challenge, key, op.expiresAt);
          insist(launch.id && launch.launchUrl, "invalid_launch");
          opened = { id: launch.id, launchUrl: launch.launchUrl, challenge, key };
        } else if (asking && !op.proved) {
          op.polling = true;
          const pending = op.pending!;
          const subject = await provider.subject(pending.id, pending.key, scope, pending.challenge, op.expiresAt);
          insist(subject === null || (typeof subject === "string" && /^[1-9][0-9]{0,76}$/.test(subject) &&
            BigInt(subject) < SCALAR_FIELD), "invalid_subject");
          if (subject !== null) op.proved = subject;
        }
      } catch (error) {
        if (!opening && error instanceof Error && error.message === "bridge_expired")
          throw new CommunityError("verification_changed", 409);
        if (opening || (error instanceof Error && error.message === "provider_unavailable_or_invalid"))
          throw new CommunityError("verification_unavailable", 503);
        throw new CommunityError("verification_refused", 403);
      }
      await confirm();
      insist(active(id) === op && available(s.communityId), "verification_changed", 409);
      if (signal.aborted) throw new CommunityError("request_cancelled", 409);
      ended = false;
      // A poll may have completed while a repeated open was confirming.
      if (op.subject) return { state: "complete" };
      if (opened) op.pending = opened;
      if (step === "open") return { state: "pending", launchUrl: op.pending!.launchUrl };
      if (!op.proved) return { state: "pending" };
      delete op.pending;
      op.subject = op.proved;
      return { state: "complete" };
    } catch (error) {
      if (ended || (error instanceof CommunityError && error.status < 500 && error.code !== "request_cancelled")) invalidate();
      throw error;
    } finally {
      held.inFlight = Math.max(0, (held.inFlight ?? 1) - 1);
      if (asking) op.polling = false;
      if (held.inFlight === 0) {
        const done = held.resolveSettled;
        held.settled = undefined;
        held.resolveSettled = undefined;
        done?.();
      }
      signal.removeEventListener("abort", invalidate);
    }
  };
  if (store) stores.set(check, Object.freeze({ database: store.database,
    issuer: hashJson(["song-membership/1", purpose, communityId, appId, scope]) }));
  return check;
}
