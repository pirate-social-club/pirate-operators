import { AsyncLocalStorage } from "node:async_hooks";
import {
  BaseError,
  ContractFunctionRevertedError,
  ExecutionRevertedError,
  type PublicClient,
} from "viem";
import { CommunityError } from "../packages/community/common.ts";
import { isRegistrationAnchorFallbackAllowed } from "./community-registration-block.ts";

/** The chain could not be asked. Nothing was refused. `cause` is the error the
 * reader reported, which is what a waiting request still gets. */
export class ChainUnreachable extends Error {}
export const chainUnreachable = (error: unknown) =>
  error instanceof ChainUnreachable || isRegistrationAnchorFallbackAllowed(error);

/** Whether the chain or verified reader explicitly refused authority (as opposed
 * to a transport/runtime outage whose wording no list knows, such as workerd's
 * dropped-connection errors). */
export const authorityRefused = (error: unknown) =>
  error instanceof CommunityError
    ? error.code !== "community_authority_unavailable" &&
      error.code !== "community_registration_confirming"
    : error instanceof BaseError &&
      !!error.walk(
        (part) =>
          part instanceof ContractFunctionRevertedError ||
          part instanceof ExecutionRevertedError,
      );

/** The proof a read belongs to. Several run at a time on one client, and one
 * proof's network failure must not excuse another one's refusal. */
const proofs = new AsyncLocalStorage<{ count: number }>();
/** Tells the proof that made it when a read did not reach the chain. */
export function watchChain<T extends PublicClient>(client: T): T {
  return new Proxy(client, {
    get(target, name) {
      const value = Reflect.get(target, name);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const seen = proofs.getStore(),
          result: unknown = Reflect.apply(value, target, args);
        if (seen && result instanceof Promise)
          result.catch((error: unknown) => {
            if (chainUnreachable(error)) seen.count++;
          });
        return result;
      };
    },
  });
}

/** The two answers readers give for a read that failed, whatever the reason. */
const MASKED = new Set(["public_post_provenance_unavailable", "video_read_unavailable"]);
/** Runs one proof. If it failed with a masked answer while the chain was out of
 * reach, says so. Every other failure stays the refusal it is. */
export async function watched<T>(proof: () => Promise<T>): Promise<T> {
  const seen = { count: 0 };
  try {
    return await proofs.run(seen, proof);
  } catch (error) {
    if (
      seen.count > 0 &&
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
