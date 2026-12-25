import { CommunityError } from "../packages/community/common.ts";

export interface PlaceLimit {
  /** Requests of this kind that may ask the chain at once. */
  readonly active: number;
  /** Extra requests that wait briefly for a place before refusing. */
  readonly waiting: number;
}

/** A slot whose caller disappeared without running finally is freed after this. */
const LOST_MS = 60_000;
/** How long a waiting caller watches memory for a free place. */
const WAIT_MS = 15_000;
const POLL_MS = 25;

/** Bounds concurrent chain work on uncached public pages, single posts and
 * sign-in challenges without getting in a normal visitor's way. */
export const PUBLIC_REQUEST_LIMITS = {
  feed_page: { active: 2, waiting: 4 },
  post: { active: 8, waiting: 16 },
  auth: { active: 4, waiting: 8 },
} as const satisfies Record<string, PlaceLimit>;

export type PublicRequestKind = keyof typeof PUBLIC_REQUEST_LIMITS;

interface Ticket {
  readonly startedAt: number;
}

/** Bounds how many operations of each named kind run at once in this process.
 *
 * No caller ever awaits another request's promise (workerd ends a request's
 * work when its visitor leaves); waiting callers watch this memory instead and
 * fail with 503 public_result_busy once the queue is full or the wait runs out. */
export class ConcurrentPlaces {
  private readonly running = new Map<string, Set<Ticket>>();
  private readonly queued = new Map<string, Set<Ticket>>();
  private readonly limits: Readonly<Record<string, PlaceLimit>>;
  private readonly now: () => number;
  private readonly wait: (ms: number) => Promise<void>;
  private readonly waitMs: number;

  constructor(options: {
    limits: Readonly<Record<string, PlaceLimit>>;
    now?: () => number;
    wait?: (ms: number) => Promise<void>;
    waitMs?: number;
  }) {
    this.limits = options.limits;
    this.now = options.now ?? Date.now;
    this.wait = options.wait ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
    this.waitMs = options.waitMs ?? WAIT_MS;
  }

  async run<T>(kind: string, work: () => Promise<T>): Promise<T> {
    const limit = this.limits[kind];
    if (!limit) return work();
    const active = this.bucket(this.running, kind);
    const waiting = this.bucket(this.queued, kind);
    this.prune(active, LOST_MS);
    this.prune(waiting, this.waitMs + LOST_MS);

    if (active.size >= limit.active) {
      if (waiting.size >= limit.waiting)
        throw new CommunityError("public_result_busy", 503);
      const ticket: Ticket = { startedAt: this.now() };
      waiting.add(ticket);
      try {
        for (;;) {
          const waited = this.now() - ticket.startedAt;
          if (waited < 0 || waited > this.waitMs)
            throw new CommunityError("public_result_busy", 503);
          await this.wait(POLL_MS);
          this.prune(active, LOST_MS);
          if (active.size < limit.active) break;
        }
      } finally {
        waiting.delete(ticket);
        if (!waiting.size && this.queued.get(kind) === waiting) this.queued.delete(kind);
      }
    }

    const slot: Ticket = { startedAt: this.now() };
    active.add(slot);
    try {
      return await work();
    } finally {
      active.delete(slot);
      if (!active.size && this.running.get(kind) === active) this.running.delete(kind);
    }
  }

  private bucket(map: Map<string, Set<Ticket>>, kind: string) {
    let set = map.get(kind);
    if (!set) {
      set = new Set();
      map.set(kind, set);
    }
    return set;
  }

  private prune(set: Set<Ticket>, maxAge: number) {
    const at = this.now();
    for (const ticket of set) {
      const age = at - ticket.startedAt;
      if (age < 0 || age > maxAge) set.delete(ticket);
    }
  }
}
