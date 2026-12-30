import type { OperatorWritePreviewRequest } from "./operator-names-client.ts";
import type { OperatorCurrentAttemptRecord, OperatorPendingHashDelivery, OperatorWriteStorage } from "./operator-write-flow.ts";

export function writeStorageKey(tld: string): string {
  return "pirate:names:operator-write:v1:" + tld.toLowerCase();
}

/** Read only during upgrade from the separate delivery list. */
export function writeDeliveryQueueKey(tld: string): string {
  return "pirate:names:operator-write-delivery:v1:" + tld.toLowerCase();
}

export type HashDelivery = Pick<OperatorPendingHashDelivery, "attemptId" | "tld" | "planId" | "stepIndex" | "transactionHash">;

export interface ActiveSave extends Omit<OperatorCurrentAttemptRecord, "awaitingNextPart" | "request" | "binding"> {
  readonly state: "pending_send" | "delivering" | "confirming" | "next_part" | "conflict";
  readonly request: OperatorWritePreviewRequest | null;
  readonly binding?: OperatorCurrentAttemptRecord["binding"];
  /** Only a pre-hash replacement may fall back to a previous attempt. */
  readonly fallback?: ActiveSave;
}

interface SaveRecord {
  readonly active: ActiveSave | null;
  readonly unacked: readonly (HashDelivery & { readonly unrelatedLegacy?: true })[];
  /** Acknowledged hashes no longer represented by the current prompt or its fallback. */
  readonly receipts: readonly HashDelivery[];
}

type Event =
  | { kind: "reserve"; expected: ActiveSave | null; attempt: OperatorCurrentAttemptRecord }
  | { kind: "decline"; id: string; expected?: OperatorCurrentAttemptRecord; rejected?: boolean }
  | { kind: "finish"; id: string; expected?: ActiveSave | null }
  | { kind: "hash"; item: HashDelivery }
  | { kind: "ack"; item: HashDelivery; outcome: "complete" | "noop" | "receipt_unconfirmed" | "conflict" }
  | { kind: "advance"; id: string; planId: string; step: number; total: number; block?: string; item?: HashDelivery };

function delivery({ attemptId, tld, planId, stepIndex, transactionHash }: HashDelivery): HashDelivery {
  return { attemptId, tld, planId, stepIndex, transactionHash };
}

export function sameDelivery(a: HashDelivery, b: HashDelivery): boolean {
  return a.tld === b.tld && a.attemptId === b.attemptId && a.planId === b.planId &&
    a.stepIndex === b.stepIndex && a.transactionHash === b.transactionHash;
}

function hasId(value: unknown, tld: string): value is HashDelivery {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<HashDelivery>;
  return item.tld === tld && typeof item.attemptId === "string" && typeof item.planId === "string" &&
    typeof item.stepIndex === "number" && Number.isSafeInteger(item.stepIndex) && item.stepIndex >= 0;
}

function readActive(value: unknown, tld: string): ActiveSave | null {
  if (!hasId(value, tld)) return null;
  const a = value as unknown as ActiveSave;
  if (typeof a.totalSteps !== "number" || typeof a.createdAtMs !== "number") return null;
  if (a.request && (!a.request.review || !a.request.changes)) return null;
  if (a.transactionHash !== null && typeof a.transactionHash !== "string") return null;
  if (!["pending_send", "delivering", "confirming", "next_part", "conflict"].includes(a.state)) return null;
  if (a.fallback && !readActive(a.fallback, tld)) return null;
  return a;
}

/** A legacy current attempt wins over unrelated history. With only conflicts,
 * the last recorded conflict supersedes all earlier attempts. */
function upgrade(tld: string, value: unknown, queue: unknown): SaveRecord {
  const previous = hasId(value, tld) ? value as unknown as OperatorCurrentAttemptRecord : null;
  const entries: OperatorPendingHashDelivery[] = Array.isArray(queue)
    ? queue.filter((item) => hasId(item, tld) && typeof item.transactionHash === "string") : [];
  const match = previous ? entries.find((item) => item.attemptId === previous.attemptId)
    : entries.slice().reverse().find((item) => item.conflict);
  let active: ActiveSave | null = null;
  if (previous || match) {
    const source = (previous ?? match)!;
    const request = previous?.request ?? match?.request ?? null;
    const hash = match?.transactionHash ?? previous?.transactionHash ?? null;
    active = {
      attemptId: source.attemptId, tld, planId: source.planId, stepIndex: source.stepIndex,
      totalSteps: previous?.totalSteps ?? source.stepIndex + 1,
      request, baseline: previous?.baseline ?? match?.baseline,
      binding: previous?.binding ?? (request && {
        operator: request.review.operator, enrollmentEpoch: request.review.enrollmentEpoch,
      }) ?? undefined,
      checkedBlockNumber: previous?.checkedBlockNumber ?? match?.checkedBlockNumber,
      createdAtMs: previous?.createdAtMs ?? 0,
      state: match?.conflict ? "conflict" : previous?.awaitingNextPart ? "next_part" : hash ? "delivering" : "pending_send",
      transactionHash: hash,
    };
  }
  // A standalone legacy queue can predate any settings save. Continue its
  // read-only delivery without attaching it to a later, independent operation.
  const unacked = entries.filter((item) => !item.conflict).map((item) =>
    !active && !item.request ? { ...delivery(item), unrelatedLegacy: true as const } : delivery(item));
  if (active?.state === "delivering" && active.transactionHash && !match) {
    unacked.push(delivery({ ...active, transactionHash: active.transactionHash }));
  }
  return { active, unacked, receipts: [] };
}

export function hasPendingReceipt(save: ActiveSave): boolean {
  return save.state === "delivering" || save.state === "confirming" ||
    Boolean(save.fallback && hasPendingReceipt(save.fallback));
}

/** A returned hash can update the predecessor of a still-unanswered replacement.
 * It cannot promote a superseded attempt back over a later submitted hash. */
function transition(active: ActiveSave, event: Event): ActiveSave | null {
  if (event.kind === "reserve") return active;
  const id = "id" in event ? event.id : event.item.attemptId;
  if (active.attemptId !== id) {
    if (!active.fallback || event.kind === "finish") return active;
    const fallback = transition(active.fallback, event);
    return fallback === active.fallback ? active : { ...active, fallback: fallback ?? undefined };
  }
  if (event.kind === "decline") {
    if (active.state !== "pending_send" || active.transactionHash !== null) return active;
    if (event.expected && (event.expected.planId !== active.planId || event.expected.stepIndex !== active.stepIndex ||
        event.expected.createdAtMs !== active.createdAtMs)) return active;
    return active.fallback ?? null;
  }
  if (event.kind === "finish") {
    if (event.expected !== undefined && !sameAttempt(active, event.expected)) return active;
    return hasPendingReceipt(active) ? active : null;
  }
  if (active.state === "conflict") return active;
  if (event.kind === "advance") {
    if (event.item && (active.transactionHash !== event.item.transactionHash || active.stepIndex !== event.item.stepIndex)) return active;
    if (active.planId !== event.planId || event.step <= active.stepIndex) return active;
    if (!event.item && active.transactionHash) return active;
    return { ...active, state: "next_part", stepIndex: event.step, totalSteps: event.total,
      checkedBlockNumber: event.block ?? active.checkedBlockNumber, transactionHash: null, fallback: undefined };
  }
  if (!("item" in event)) return active;
  const item = event.item;
  if (item.planId !== active.planId || item.stepIndex !== active.stepIndex ||
      (active.transactionHash && active.transactionHash !== item.transactionHash)) return active;
  if (event.kind === "hash") {
    if (active.state !== "pending_send") return active;
    return { ...active, state: "delivering", transactionHash: item.transactionHash, fallback: undefined };
  }
  if (active.state !== "delivering" && active.state !== "confirming") return active;
  if (event.outcome === "conflict") return { ...active, state: "conflict" };
  if (event.outcome === "receipt_unconfirmed") return { ...active, state: "confirming" };
  return null;
}

function sameAttempt(active: ActiveSave | null | undefined, expected: ActiveSave | null): boolean {
  return !active || !expected ? !active && !expected :
    active.attemptId === expected.attemptId && active.planId === expected.planId &&
    active.stepIndex === expected.stepIndex && active.state === expected.state &&
    active.createdAtMs === expected.createdAtMs && active.transactionHash === expected.transactionHash &&
    sameAttempt(active.fallback, expected.fallback ?? null);
}

export function hasDetachedEvidence(record: SaveRecord): boolean {
  const { active } = record;
  return record.receipts.length > 0 || record.unacked.some((item) => item.unrelatedLegacy !== true &&
    !(active?.state === "delivering" && active.transactionHash && sameDelivery({ ...active, transactionHash: active.transactionHash }, item)));
}

function canPrompt(record: SaveRecord, expected: ActiveSave | null): boolean {
  return !hasDetachedEvidence(record) && !(record.active && hasPendingReceipt(record.active)) &&
    sameAttempt(record.active, expected);
}

function confirmations(active: ActiveSave | null): HashDelivery[] {
  const items: HashDelivery[] = [];
  for (let save = active; save; save = save.fallback ?? null) {
    if (save.state === "confirming" && save.transactionHash) {
      items.push(delivery({ ...save, transactionHash: save.transactionHash }));
    }
  }
  return items;
}

function reduce(record: SaveRecord, event: Event): SaveRecord | null {
  let { active, unacked } = record;
  if (event.kind === "reserve") {
    if (!canPrompt(record, event.expected)) return null;
    return { ...record, active: { ...event.attempt, state: "pending_send", fallback: active ?? undefined } };
  }

  // A new hash retires a fallback's UI, never its unsettled receipt. Only the
  // exact delivery can create receipt evidence or retire it on a terminal reply.
  let receipts = [...record.receipts, ...confirmations(active)];
  if (active) active = transition(active, event);
  if (event.kind === "decline" && active === record.active) return record;
  if ("item" in event && event.item) {
    const item = event.item;
    const matches = (entry: HashDelivery) => sameDelivery(entry, item);
    if (event.kind === "hash") {
      if (!unacked.some(matches) && !receipts.some(matches)) unacked = [...unacked, delivery(item)];
    } else {
      if (event.kind === "ack" && event.outcome === "receipt_unconfirmed") {
        if (unacked.some(matches) && !receipts.some(matches)) receipts.push(delivery(item));
      } else {
        receipts = receipts.filter((entry) => !matches(entry));
      }
      unacked = unacked.filter((entry) => !matches(entry));
    }
  }
  const represented = confirmations(active);
  receipts = receipts.filter((entry) => !represented.some((current) => sameDelivery(current, entry)));
  return { active, unacked, receipts };
}

// Proof stays in this storage adapter's lifetime, including controller remounts.
// Eviction can only force a fresh review, never authorize a wallet call.
const MAX_RECENT_ANSWERS = 64;
type VerifiedAnswer = { createdAtMs: number; conflictHash: string | null };
const recentAnswers = new WeakMap<OperatorWriteStorage, Map<string, VerifiedAnswer>>();

function attemptKey(item: Pick<HashDelivery, "tld" | "attemptId" | "planId" | "stepIndex">): string {
  return JSON.stringify([item.tld, item.attemptId, item.planId, item.stepIndex]);
}

const memory = new WeakMap<OperatorWriteStorage, Map<string, { raw: string | null; record: SaveRecord }>>();

/** The only writer of the per-TLD save. All transitions start from a fresh read.
 * If persistence fails after send, share the evidence with remounted controllers. */
export class OperatorSaveStore {
  private readonly pending;
  private readonly answers: Map<string, VerifiedAnswer>;
  private readonly storage: OperatorWriteStorage;
  constructor(storage: OperatorWriteStorage) {
    this.storage = storage;
    this.answers = recentAnswers.get(storage) ?? new Map<string, VerifiedAnswer>();
    recentAnswers.set(storage, this.answers);
    this.pending = memory.get(storage) ?? new Map<string, { raw: string | null; record: SaveRecord }>();
    memory.set(storage, this.pending);
  }

  afterDeclines(seen: ActiveSave | null): ActiveSave | null {
    if (!seen || seen.state !== "pending_send" || seen.transactionHash !== null) return seen;
    const fallback = this.afterDeclines(seen.fallback ?? null);
    const answer = this.answers.get(attemptKey(seen));
    if (answer?.createdAtMs === seen.createdAtMs && answer.conflictHash === null) return fallback;
    return fallback === (seen.fallback ?? null) ? seen : { ...seen, fallback: fallback ?? undefined };
  }

  // Before first display a late hash may already have reached a terminal
  // conflict. This proof never excuses a hash during a wallet-capable run.
  conflictBeforeOpen(seen: ActiveSave): ActiveSave | null {
    const answer = this.answers.get(attemptKey(seen));
    if (!answer?.conflictHash || answer.createdAtMs !== seen.createdAtMs) return null;
    const { active } = this.inspect(seen.tld);
    return sameAttempt(active, { ...seen, state: "conflict", transactionHash: answer.conflictHash }) ? active : null;
  }

  canPrompt(record: SaveRecord, seen: ActiveSave | null): boolean {
    return canPrompt(record, this.afterDeclines(seen));
  }

  private read(tld: string): { raw: string | null; record: SaveRecord; legacy: boolean } {
    const raw = this.storage.getItem(writeStorageKey(tld));
    const fallback = this.pending.get(tld);
    if (fallback && fallback.raw === raw) return { ...fallback, legacy: false };
    const parsed = raw ? JSON.parse(raw) : null;
    let record: SaveRecord;
    const legacy = !parsed || !Array.isArray(parsed.unacked);
    if (legacy) {
      const queue = this.storage.getItem(writeDeliveryQueueKey(tld));
      record = upgrade(tld, parsed, queue ? JSON.parse(queue) : []);
    } else {
      const active = readActive(parsed.active, tld);
      if (parsed.active && !active) throw new Error("invalid_save");
      const valid = (item: unknown) => hasId(item, tld) && typeof item.transactionHash === "string";
      record = {
        active,
        unacked: parsed.unacked.filter(valid),
        receipts: Array.isArray(parsed.receipts) ? parsed.receipts.filter(valid) : [],
      };
    }
    if (fallback) {
      for (const item of fallback.record.unacked) record = reduce(record, { kind: "hash", item })!;
      for (const item of fallback.record.receipts) {
        if (!record.receipts.some((entry) => sameDelivery(entry, item))) {
          record = { ...record, receipts: [...record.receipts, item] };
        }
      }
    }
    return { raw, record, legacy };
  }

  private persist(tld: string, record: SaveRecord, reserve: boolean): boolean {
    const key = writeStorageKey(tld);
    // Probe enough space for the actual hash and its unacknowledged delivery without
    // ever writing a simulated transaction into the active slot.
    const padding = reserve && record.active
      ? "f".repeat(66 + JSON.stringify(delivery({ ...record.active, transactionHash: "f".repeat(66) })).length)
      : undefined;
    const raw = !record.active && !record.unacked.length && !record.receipts.length ? null : JSON.stringify({ ...record, padding });
    if (!raw) this.storage.removeItem(key);
    else this.storage.setItem(key, raw);
    if (this.storage.getItem(key) !== raw) return false;
    this.pending.delete(tld);
    return true;
  }

  inspect(tld: string): SaveRecord {
    try {
      const { record, legacy } = this.read(tld);
      // A lone pre-hash legacy attempt already occupies one key. Leave it
      // untouched until its first transition, including while another tab owns it.
      if (legacy && (record.unacked.length || this.storage.getItem(writeDeliveryQueueKey(tld)))) {
        try {
          if (this.persist(tld, record, false)) this.storage.removeItem(writeDeliveryQueueKey(tld));
        } catch { /* The legacy evidence is still readable. */ }
      }
      return record;
    } catch {
      return this.pending.get(tld)?.record ?? { active: null, unacked: [], receipts: [] };
    }
  }

  apply(tld: string, event: Event, review?: { prior: ActiveSave | null }): boolean {
    let raw: string | null = null;
    let record: SaveRecord | null = null;
    try {
      const current = this.read(tld);
      raw = current.raw;
      if (event.kind === "hash") this.answers.delete(attemptKey(event.item));
      if (event.kind === "reserve") event = { ...event, expected: this.afterDeclines(event.expected) };
      record = reduce(current.record, event);
      if (!record || record === current.record) return false;
      if (this.persist(tld, record, event.kind === "reserve")) {
        // Carry a review through our own reservation or receipt transition only
        // when the complete input chain (including every hash) still matches.
        if (review && sameAttempt(current.record.active, this.afterDeclines(review.prior))) {
          review.prior = record.active;
        }
        if (event.kind === "decline" && event.rejected && event.expected) {
          this.answers.set(attemptKey(event.expected), { createdAtMs: event.expected.createdAtMs, conflictHash: null });
        } else if (event.kind === "ack" && event.outcome === "conflict" &&
            record.active !== current.record.active && record.active?.state === "conflict" &&
            record.active.attemptId === event.item.attemptId) {
          this.answers.set(attemptKey(event.item), {
            createdAtMs: record.active.createdAtMs, conflictHash: event.item.transactionHash,
          });
        }
        if (this.answers.size > MAX_RECENT_ANSWERS) this.answers.delete(this.answers.keys().next().value!);
        if (current.legacy) this.storage.removeItem(writeDeliveryQueueKey(tld));
        return true;
      }
    } catch { /* Never grant a prompt on a failed reservation. */ }
    if (event.kind !== "reserve") {
      const prior = this.pending.get(tld)?.record ?? { active: null, unacked: [], receipts: [] };
      this.pending.set(tld, { raw, record: record ?? reduce(prior, event)! });
    }
    return false;
  }
}
