import { AsyncLocalStorage } from "node:async_hooks";
import {
  BaseError, BlockNotFoundError, CallExecutionError, ContractFunctionExecutionError,
  ContractFunctionRevertedError, ExecutionRevertedError, HttpRequestError, ResponseBodyTooLargeError,
  RpcError, RpcRequestError, SocketClosedError, TimeoutError, TransactionReceiptNotFoundError,
  UnknownNodeError, WaitForTransactionReceiptTimeoutError, WebSocketRequestError, type PublicClient,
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
  "public_result_busy", "public_audio_proof_expired", "public_ipfs_unavailable",
]);
const CHAIN_NOT_FOUND = new Set(["TransactionReceiptNotFoundError", "BlockNotFoundError"]);
const MP3_TRANSIENT = new Set(["aborted", "stream_failed"]);
const viemTransient = (part: unknown) =>
  part instanceof HttpRequestError || part instanceof WebSocketRequestError ||
  part instanceof SocketClosedError || part instanceof ResponseBodyTooLargeError ||
  part instanceof TimeoutError || part instanceof RpcRequestError ||
  part instanceof RpcError || part instanceof UnknownNodeError ||
  part instanceof WaitForTransactionReceiptTimeoutError;

/** A viem error representing a revert, missing block/receipt, or undecodable
 * chain answer rather than a transport, RPC server, or timeout failure. */
function viemRefused(error: unknown): boolean {
  if (!(error instanceof BaseError)) return false;
  if (error.walk((part) => part instanceof ContractFunctionRevertedError || part instanceof ExecutionRevertedError))
    return true;
  if (error.walk(viemTransient)) return false;
  let leaf: unknown = error;
  while (leaf instanceof BaseError && leaf.cause !== undefined) leaf = leaf.cause;
  return leaf instanceof BaseError && leaf.name !== "BaseError" &&
    !(leaf instanceof CallExecutionError) && !(leaf instanceof ContractFunctionExecutionError);
}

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

/** Converts an unreadable configuration or post document (invalid UTF-8/JSON) into a coded refusal. */
export const decodeRefusal = (code: string) => (error: unknown): never => {
  if (error instanceof SyntaxError || error instanceof TypeError) throw new CommunityError(code, 503);
  throw error;
};

/** Whether the chain or verified reader explicitly refused authority or
 * returned a broken contract/log answer. */
export const authorityRefused = (error: unknown) =>
  error instanceof CommunityError ? !NOT_REFUSED.has(error.code) : viemRefused(error);

/** Real refusals: coded CommunityError (outside NOT_REFUSED), MediaError,
 * non-transient Mp3WindowFailure, viem revert/decode/not-found errors, and
 * receipt/block not-found. */
export const answerRefused = (error: unknown) =>
  !(error instanceof ChainUnreachable) &&
  (authorityRefused(error) ||
    error instanceof MediaError ||
    (error instanceof Mp3WindowFailure && !MP3_TRANSIENT.has(error.reason)) ||
    chainNotFound(error));

export const chainUnreachable = (error: unknown) => !answerRefused(error);

/** The proof a read belongs to. Several run at a time on one client, and one
 * proof's network failure must not excuse another one's refusal (nor another
 * song's missing receipt in the same batch). */
const proofs = new AsyncLocalStorage<{ unreachable: number; refused: number }>();
/** Tells the proof that made it when a read did not reach the chain or was refused. */
export function watchChain<T extends PublicClient>(client: T): T {
  return new Proxy(client, {
    get(target, name) {
      const value = Reflect.get(target, name);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const seen = proofs.getStore(),
          result: unknown = Reflect.apply(value, target, args);
        if (seen && result instanceof Promise)
          result.then(
            (resolved) => { if (name === "getTransactionReceipt" && resolved == null) seen.refused++; },
            (error: unknown) => { if (chainUnreachable(error)) seen.unreachable++; else seen.refused++; },
          );
        return result;
      };
    },
  });
}

/** The two answers readers give for a read that failed, whatever the reason. */
const MASKED = new Set(["public_post_provenance_unavailable", "video_read_unavailable"]);
/** Runs one proof. If it failed with a masked answer while the chain was out of
 * reach and no read in the proof was refused, says so. Every other failure stays
 * the refusal it is. */
export async function watched<T>(proof: () => Promise<T>): Promise<T> {
  const seen = { unreachable: 0, refused: 0 };
  try {
    return await proofs.run(seen, proof);
  } catch (error) {
    if (seen.unreachable > 0 && seen.refused === 0 && error instanceof CommunityError && MASKED.has(error.code))
      throw new ChainUnreachable("chain_unreachable", { cause: error });
    throw error;
  }
}
/** What a request without a kept answer reports. */
export const reported = (error: unknown) =>
  error instanceof ChainUnreachable ? error.cause : error;
