import type { PublicClient } from "viem";
import { CommunityError } from "../packages/community/common.ts";
import { isRegistrationAnchorFallbackAllowed } from "./community-registration-block.ts";

/** The chain could not be asked. Nothing was refused. `cause` is the error the
 * reader reported, which is what a waiting request still gets. */
export class ChainUnreachable extends Error {}
export const chainUnreachable = (error: unknown) =>
  error instanceof ChainUnreachable || isRegistrationAnchorFallbackAllowed(error);

const failures = new WeakMap<object, { count: number }>();
/** Counts the reads of this client that did not reach the chain. */
export function watchChain<T extends PublicClient>(client: T): T {
  const seen = { count: 0 };
  const watched = new Proxy(client, {
    get(target, name) {
      const value = Reflect.get(target, name);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const result: unknown = Reflect.apply(value, target, args);
        if (result instanceof Promise)
          result.catch((error: unknown) => {
            if (chainUnreachable(error)) seen.count++;
          });
        return result;
      };
    },
  });
  failures.set(watched, seen);
  return watched;
}

/** The two answers readers give for a read that failed, whatever the reason. */
const MASKED = new Set(["public_post_provenance_unavailable", "video_read_unavailable"]);
/** Runs one proof. If it failed with a masked answer while the chain was out of
 * reach, says so. Every other failure stays the refusal it is. */
export async function watched<T>(client: PublicClient, proof: () => Promise<T>): Promise<T> {
  const seen = failures.get(client),
    before = seen?.count ?? 0;
  try {
    return await proof();
  } catch (error) {
    if (
      seen &&
      seen.count > before &&
      error instanceof CommunityError &&
      MASKED.has(error.code)
    )
      throw new ChainUnreachable("chain_unreachable", { cause: error });
    throw error;
  }
}
/** What a request without a kept answer reports. */
export const reported = (error: unknown) =>
  error instanceof ChainUnreachable ? error.cause : error;
