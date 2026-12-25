import { AsyncLocalStorage } from "node:async_hooks";
import {
  BaseError,
  BlockNotFoundError,
  ContractFunctionRevertedError,
  ExecutionRevertedError,
  TransactionReceiptNotFoundError,
  type PublicClient,
} from "viem";
import { CommunityError } from "../packages/community/common.ts";
import { MediaError } from "../packages/community-media/validation.ts";
import { Mp3WindowFailure } from "../packages/moderation/mp3-frames.ts";

/** The chain could not be asked. Nothing was refused. `cause` is the error the
 * reader reported, which is what a waiting request still gets. */
export class ChainUnreachable extends Error {}

const NOT_REFUSED = new Set([
  "community_authority_unavailable", "community_registration_confirming",
  "public_index_catching_up", "posts_not_confirmed", "catalog_pending",
  "public_result_busy", "public_audio_proof_expired",
]);
const CHAIN_NOT_FOUND = new Set(["TransactionReceiptNotFoundError", "BlockNotFoundError"]);
const CHAIN_DECODE_REFUSALS = new Set([
  "AbiEventSignatureEmptyTopicsError",
  "AbiEventSignatureNotFoundError",
  "DecodeLogTopicsMismatch",
  "DecodeLogDataMismatch",
  "ContractFunctionZeroDataError",
  "AbiDecodingZeroDataError",
  "AbiDecodingDataSizeTooSmallError",
  "AbiDecodingDataSizeInvalidError",
]);
const MP3_TRANSIENT = new Set(["aborted", "stream_failed"]);

function chainNotFound(error: unknown): boolean {
  const seen = new Set<object>();
  for (let cur: unknown = error; cur && typeof cur === "object" && !seen.has(cur); cur = (cur as { cause?: unknown }).cause) {
    seen.add(cur);
    if (cur instanceof TransactionReceiptNotFoundError || cur instanceof BlockNotFoundError ||
        (cur instanceof Error && CHAIN_NOT_FOUND.has(cur.name)))
      return true;
  }
  return false;
}

/** Whether the chain or verified reader explicitly refused authority or
 * returned an undecodable contract/log answer. */
export const authorityRefused = (error: unknown) =>
  error instanceof CommunityError
    ? !NOT_REFUSED.has(error.code)
    : error instanceof BaseError &&
      !!error.walk(
        (part) =>
          part instanceof ContractFunctionRevertedError ||
          part instanceof ExecutionRevertedError ||
          (part instanceof BaseError && CHAIN_DECODE_REFUSALS.has(part.name)),
      );

/** Real refusals: coded CommunityError (outside NOT_REFUSED), MediaError,
 * non-transient Mp3WindowFailure, EVM reverts, ABI/log decode refusals, and
 * receipt/block not-found. */
export const answerRefused = (error: unknown) =>
  !(error instanceof ChainUnreachable) &&
  (authorityRefused(error) ||
    error instanceof MediaError ||
    (error instanceof Mp3WindowFailure && !MP3_TRANSIENT.has(error.reason)) ||
    chainNotFound(error));

export const chainUnreachable = (error: unknown) => !answerRefused(error);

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
