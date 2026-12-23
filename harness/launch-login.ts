// The logins that the setup program keeps for itself, one for each identity, so
// that it does not log in again for every question. They are only in the memory
// of this process. No other command gets one, and the signing keys, the
// deployment and the databases keep their own logins.
import { MANAGED_GATE_EXECUTION_SECONDS } from "./managed-package.ts";
import { assertManagedInfisicalLifetime, type InfisicalTokenClient } from "./managed-gate-lifetime.ts";

export function keptLogins<T extends InfisicalTokenClient>() {
  const kept = new Map<string, Promise<T>>();
  let ended = false;
  /** The kept login if it lasts long enough, or a new one. Questions at the same time share it. */
  async function get(who: string, login: () => Promise<T>): Promise<T> {
    const old = kept.get(who);
    if (old) try { return assertManagedInfisicalLifetime(await old, Date.now() + MANAGED_GATE_EXECUTION_SECONDS * 1000); }
    catch { if (kept.get(who) === old) kept.delete(who); }
    const other = kept.get(who);
    if (other) return other;
    const made = login();
    if (!ended) kept.set(who, made);
    try { return await made; }
    catch (error) {
      if (kept.get(who) === made) kept.delete(who);
      throw error;
    }
  }
  return {
    get,
    /** After any failure the next question logs in anew, because the login may have been withdrawn. */
    async use<R>(who: string, login: () => Promise<T>, ask: (sdk: T) => Promise<R>): Promise<R> {
      const sdk = await get(who, login), from = kept.get(who);
      try { return await ask(sdk); }
      catch (error) {
        if (from && kept.get(who) === from) kept.delete(who);
        throw error;
      }
    },
    /** At the end or on a stop. Nothing is kept from here on. */
    end() { ended = true; kept.clear(); },
  };
}
