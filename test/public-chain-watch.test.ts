import assert from "node:assert/strict";
import test from "node:test";
import {
  BaseError,
  BlockNotFoundError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  decodeEventLog,
  encodeErrorResult,
  ExecutionRevertedError,
  HttpRequestError,
  TransactionReceiptNotFoundError,
  type Hex,
  type PublicClient,
} from "viem";
import { CommunityError } from "../packages/community/common.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import { MediaError } from "../packages/community-media/validation.ts";
import { Mp3WindowFailure } from "../packages/moderation/mp3-frames.ts";
import {
  answerRefused,
  chainUnreachable,
  reported,
  watchChain,
  watched,
} from "../services/public-chain-watch.ts";

const timeout = Object.assign(new Error("The request timed out."), { name: "TimeoutError" }),
  missing = Object.assign(new Error("Transaction receipt could not be found."), {
    name: "TransactionReceiptNotFoundError",
  });
/** Reads a receipt the way the post index does: any failure becomes one code. */
const proofOf = (failure: Error, code = "public_post_provenance_unavailable") => {
  const client = watchChain({
    getTransactionReceipt: async () => { throw failure; },
  } as unknown as PublicClient);
  return watched(() =>
    client.getTransactionReceipt({ hash: "0x" }).catch(() => {
      throw new CommunityError(code, 503);
    }),
  ).then(
    () => assert.fail("the proof failed"),
    (error: unknown) => error,
  );
};

test("a receipt that could not be asked for is not a refusal, and is reported as before", async () => {
  const error = await proofOf(timeout);
  assert.equal(chainUnreachable(error), true);
  assert.equal((reported(error) as CommunityError).code, "public_post_provenance_unavailable");
});

test("a receipt the chain does not have stays a refusal", async () => {
  assert.equal(chainUnreachable(await proofOf(missing)), false);
});

test("a definite refusal stays one, even if another read timed out before it", async () => {
  assert.equal(chainUnreachable(await proofOf(timeout, "public_post_state_changed")), false);
});

test("a timeout in an earlier proof does not excuse the next one", async () => {
  let failure: Error = timeout;
  const client = watchChain({
    getTransactionReceipt: async () => { throw failure; },
  } as unknown as PublicClient);
  const prove = () =>
    watched(() =>
      client.getTransactionReceipt({ hash: "0x" }).catch(() => {
        throw new CommunityError("public_post_provenance_unavailable", 503);
      }),
    ).catch((error: unknown) => chainUnreachable(error));
  assert.equal(await prove(), true);
  failure = missing;
  assert.equal(await prove(), false);
});

test("of two proofs running together, one's timeout does not excuse the other's refusal", async () => {
  let fail!: (error: Error) => void;
  const client = watchChain({
    getTransactionReceipt: ({ hash }: { hash: string }) =>
      hash === "0x1" ? new Promise((_, reject) => { fail = reject; }) : Promise.reject(missing),
    getBlock: () => new Promise((done) => setTimeout(done, 5)),
  } as unknown as PublicClient);
  const prove = (hash: "0x1" | "0x2") =>
    watched(async () => {
      await client.getTransactionReceipt({ hash }).catch(async () => {
        await client.getBlock(); // Both have failed before either one reports.
        throw new CommunityError("public_post_provenance_unavailable", 503);
      });
    }).catch((error: unknown) => chainUnreachable(error));
  const both = Promise.all([prove("0x1"), prove("0x2")]);
  fail(timeout);
  assert.deepEqual(await both, [true, false]);
});

test("every real refusal kind is distinguished from dropped connections and a stalled chain", async () => {
  const hash = ("0x" + "11".repeat(32)) as Hex;
  const reverted = new ContractFunctionRevertedError({
    abi: postsAbi,
    functionName: "getPost",
    data: encodeErrorResult({ abi: postsAbi, errorName: "UnknownPost" }),
  });
  let emptyTopics: unknown;
  try {
    decodeEventLog({
      abi: postsAbi,
      eventName: "PostRevisionPublished",
      topics: [],
      data: "0x",
      strict: true,
    });
  } catch (error) {
    emptyTopics = error;
  }
  assert.ok(emptyTopics instanceof BaseError);
  const zeroData = new ContractFunctionZeroDataError({ functionName: "getPost" });
  const realRefusals: [string, unknown][] = [
    ["CommunityError configuration changed", new CommunityError("community_configuration_changed", 503)],
    ["CommunityError wrong chain", new CommunityError("wrong_application_chain", 503)],
    ["CommunityError directory code changed", new CommunityError("directory_code_changed", 503)],
    ["CommunityError post state changed", new CommunityError("public_post_state_changed", 503)],
    ["CommunityError video unavailable", new CommunityError("video_post_unavailable", 503)],
    ["CommunityError song not found", new CommunityError("public_song_not_found", 404)],
    ["MediaError unavailable", new MediaError("media_unavailable", 410)],
    ["MediaError song revision changed", new MediaError("media_song_revision_changed", 409)],
    ["Mp3WindowFailure unsupported codec", new Mp3WindowFailure("unsupported_codec")],
    ["Mp3WindowFailure inconsistent facts", new Mp3WindowFailure("inconsistent_media_facts")],
    ["Mp3WindowFailure duration exceeded", new Mp3WindowFailure("duration_exceeded")],
    ["ContractFunctionRevertedError", reverted],
    ["wrapped ExecutionRevertedError", new BaseError("call failed", { cause: new ExecutionRevertedError({ message: "execution reverted" }) })],
    ["AbiEventSignatureEmptyTopicsError", emptyTopics],
    ["ContractFunctionZeroDataError", zeroData],
    ["wrapped ContractFunctionZeroDataError", new BaseError("call failed", { cause: zeroData })],
    ["TransactionReceiptNotFoundError", new TransactionReceiptNotFoundError({ hash })],
    ["BlockNotFoundError", new BlockNotFoundError({ blockNumber: 1n })],
    ["cause-wrapped BlockNotFoundError", new Error("read failed", { cause: Object.assign(new Error("missing"), { name: "BlockNotFoundError" }) })],
  ];
  for (const [label, error] of realRefusals) {
    assert.equal(answerRefused(error), true, `${label}: answerRefused`);
    assert.equal(chainUnreachable(error), false, `${label}: chainUnreachable`);
  }

  const dropped = new HttpRequestError({
    url: "https://rpc.example",
    cause: new TypeError("Network connection lost."),
  });
  const unreachableCases: [string, unknown][] = [
    ["workerd dropped connection", new Error("Network connection lost.")],
    ["workerd refused connection", new Error("internal error; reference = 0123456789abcdef")],
    ["viem HttpRequestError without status", dropped],
    ["wrapped viem HttpRequestError without status", new BaseError("call failed", { cause: dropped })],
    ["stalled chain (community_authority_unavailable)", new CommunityError("community_authority_unavailable", 503)],
    ["confirming registration", new CommunityError("community_registration_confirming", 503)],
    ["catching up index", new CommunityError("public_index_catching_up", 503)],
    ["unconfirmed posts", new CommunityError("posts_not_confirmed", 503)],
    ["pending catalog", new CommunityError("catalog_pending", 503)],
    ["store busy", new CommunityError("public_result_busy", 503)],
    ["expired audio proof", new CommunityError("public_audio_proof_expired", 503)],
    ["timeout", timeout],
    ["HTTP 503", new HttpRequestError({ url: "https://rpc.example", status: 503 })],
    ["Mp3WindowFailure aborted", new Mp3WindowFailure("aborted")],
    ["Mp3WindowFailure stream_failed", new Mp3WindowFailure("stream_failed")],
  ];
  for (const [label, error] of unreachableCases) {
    assert.equal(answerRefused(error), false, `${label}: answerRefused`);
    assert.equal(chainUnreachable(error), true, `${label}: chainUnreachable`);
  }

  // Masked reader errors behind a workerd disconnect stay unreachable; behind a revert or missing block they stay refusals.
  for (const code of ["public_post_provenance_unavailable", "video_read_unavailable"] as const) {
    const wrapped = await proofOf(dropped, code);
    assert.equal(chainUnreachable(wrapped), true, `masked disconnect (${code})`);
    assert.equal((reported(wrapped) as CommunityError).code, code);
    assert.equal(chainUnreachable(await proofOf(reverted, code)), false, `masked revert (${code})`);
    assert.equal(chainUnreachable(await proofOf(new BlockNotFoundError({ blockNumber: 1n }), code)), false, `masked missing block (${code})`);
  }
});
