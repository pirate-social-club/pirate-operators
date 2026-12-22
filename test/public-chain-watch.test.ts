import assert from "node:assert/strict";
import test from "node:test";
import type { PublicClient } from "viem";
import { CommunityError } from "../packages/community/common.ts";
import { chainUnreachable, reported, watchChain, watched } from "../services/public-chain-watch.ts";

const timeout = Object.assign(new Error("The request timed out."), { name: "TimeoutError" }),
  missing = Object.assign(new Error("Transaction receipt could not be found."), {
    name: "TransactionReceiptNotFoundError",
  });
/** Reads a receipt the way the post index does: any failure becomes one code. */
const proofOf = (failure: Error, code = "public_post_provenance_unavailable") => {
  const client = watchChain({
    getTransactionReceipt: async () => { throw failure; },
  } as unknown as PublicClient);
  return watched(client, () =>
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
    watched(client, () =>
      client.getTransactionReceipt({ hash: "0x" }).catch(() => {
        throw new CommunityError("public_post_provenance_unavailable", 503);
      }),
    ).catch((error: unknown) => chainUnreachable(error));
  assert.equal(await prove(), true);
  failure = missing;
  assert.equal(await prove(), false);
});
