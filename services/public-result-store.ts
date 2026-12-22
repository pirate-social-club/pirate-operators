/** A verified public answer is used as it is for this long. */
export const PUBLIC_RESULT_FRESH_MS = 15_000;
/** After that it is still served, while one refresh runs, up to this age. */
export const PUBLIC_RESULT_MAX_MS = 60_000;

interface Entry {
  readonly value: unknown;
  /** When its verification began, so no answer is older than it claims. */
  readonly verifiedAt: number;
}

/** Fully verified answers to public, signed-out reads, in this process only.
 *
 * Holds what the chain said, never what the community's own database says:
 * the caller checks removals and blocks there on every request. Never use it
 * for posting, sign-in, member or private media, rewards, wallet or paid Live. */
export class PublicResultStore {
  private readonly entries = new Map<string, Entry>();
  private readonly refreshes = new Map<string, { answer?: Promise<unknown> }>();
  private readonly now: () => number;
  private readonly unreachable: (error: unknown) => boolean;
  private readonly limit: number;

  constructor(options: {
    now: () => number;
    /** True only when the chain could not be asked. Every other failure is an
     * answer, and drops what is held. */
    unreachable: (error: unknown) => boolean;
    limit?: number;
  }) {
    this.now = options.now;
    this.unreachable = options.unreachable;
    this.limit = options.limit ?? 256;
  }

  async read<T>(key: string, verify: () => Promise<T>): Promise<T> {
    const entry = this.entries.get(key),
      age = entry ? this.now() - entry.verifiedAt : Infinity;
    // A clock that went back proves nothing about age.
    if (entry && age >= 0 && age < PUBLIC_RESULT_FRESH_MS)
      return entry.value as T;
    const refresh = this.refresh(key, verify);
    if (entry && age >= 0 && age <= PUBLIC_RESULT_MAX_MS) {
      refresh.catch(() => {});
      return entry.value as T;
    }
    return refresh;
  }

  /** Verifies again now, or joins the verification already running. */
  refresh<T>(key: string, verify: () => Promise<T>): Promise<T> {
    const running = this.refreshes.get(key);
    if (running?.answer) return running.answer as Promise<T>;
    const verifiedAt = this.now(),
      run: { answer?: Promise<unknown> } = {};
    this.refreshes.set(key, run);
    const answer = (async () => {
      try {
        const value = await verify();
        // Dropped while this ran: what it read may predate the reason.
        if (this.refreshes.get(key) === run) this.keep(key, { value, verifiedAt });
        return value;
      } catch (error) {
        if (this.refreshes.get(key) === run && !this.unreachable(error))
          this.entries.delete(key);
        throw error;
      } finally {
        if (this.refreshes.get(key) === run) this.refreshes.delete(key);
      }
    })();
    run.answer = answer;
    return answer;
  }

  /** Forgets an answer and ignores any verification of it still running. */
  drop(key: string) {
    this.entries.delete(key);
    this.refreshes.delete(key);
  }

  private keep(key: string, entry: Entry) {
    this.entries.delete(key);
    this.entries.set(key, entry);
    for (const oldest of this.entries.keys()) {
      if (this.entries.size <= this.limit) break;
      this.entries.delete(oldest);
    }
  }
}
