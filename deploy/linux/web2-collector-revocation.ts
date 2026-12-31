import type { foregroundCollector } from "./web2-foreground-collector.ts";

type Holder = Pick<ReturnType<typeof foregroundCollector>, "change">;

/** The service's one revocation signal. Each admitted lookup gets its own
 * lifetime. Whoever changes something that lookup relied on ends the lifetime
 * first, and only a new lookup, which reads everything again, starts another. */
export function collectorRevocation(holder: () => Holder | undefined) {
  let lifetime = new AbortController();
  function revoke(reason: string) {
    const ended = lifetime;
    lifetime = new AbortController();
    ended.abort(new Error(reason));
  }
  return {
    /** Take this before the first read, so that a change during the reads
     * also ends what they admit. */
    current: () => lifetime.signal,
    /** For an owner that must not wait: the application has already ended, or
     * members are being shut out now. */
    revoke,
    /** Revoke, wait for the confirmed drain, then change. */
    async before<T>(reason: string, action: () => Promise<T>): Promise<T> {
      revoke(reason);
      const collector = holder();
      if (!collector) return action();
      // The holder stays closed after a failed change of the installation. A
      // refused approval or storage key changes nothing that the next lookup
      // does not read again, so it must not end collection for good.
      const outcome = await collector.change(async () => {
        try {
          return { value: await action() };
        } catch (error) {
          return { error };
        } finally {
          // A lookup cannot start during a change, but its signal may have
          // been taken just before it.
          revoke(reason);
        }
      });
      if ("error" in outcome) throw outcome.error;
      return outcome.value;
    },
  };
}
