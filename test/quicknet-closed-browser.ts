import assert from "node:assert/strict";
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, getAbiItem,
  zeroHash, type Address, type Hex, type PublicClient } from "viem";
import { digest, type Signed } from "../packages/protocol/index.ts";
import type { KaraokeResultBody } from "../packages/protocol/payments.ts";
import { orderedExercisesHash, packOutcomes, resultCommitment, type TerminalResult }
  from "../packages/protocol/learning-results.ts";
import { resultsV4Abi } from "../packages/protocol/learning-results-v4.ts";
import { hashText } from "../packages/community/common.ts";
import { karaokePublicationRoute } from "../services/karaoke-publication-proof.ts";
import type { ResultStore } from "../services/learning-transactions.ts";
import type { Env } from "../services/runtime.ts";

type Take = Signed<KaraokeResultBody>;

// The learner has already authorized V4. The only community result input is
// the retained ticket. The operator's journal and numbered reads are offline.
export function closedBrowser(input: {
  db: D1Database; client: PublicClient; contract: Address; operator: Address;
  communityId: Hex; posts: Address; postId: Hex;
}) {
  const { db, client, contract, operator, communityId, posts, postId } = input;
  const rows = new Map<string, unknown>();
  const target = { version: 4, chainId: 6343, contract };
  const authority = {
    SERVICE_MODE: "internal", PAYMENT_CHAIN_ID: "6343", SIGNATURE_CHAIN_ID: "6343",
    OPERATOR_ADDRESS: operator, COMMUNITY_ID: communityId, RESULTS_V4_CONTRACT: contract,
  } as Env;
  const store = { get: (key: string) => rows.get(key) } as unknown as ResultStore;
  const receipts = new Map<Hex, unknown>(), commitments = new Map<Hex, Hex>();
  const state = { reads: 0, replacement: undefined as Take | undefined, changed: false };
  const binding = {
    async fetch(url: string, init: RequestInit) {
      if (url === "http://service/result") {
        const { ticketId } = JSON.parse(String(init.body));
        state.reads++;
        return Response.json(state.replacement ?? rows.get("result:" + ticketId));
      }
      assert.equal(url, "http://service/karaoke-publication-proof");
      return karaokePublicationRoute(new Request(url, init), authority, store);
    },
  } as unknown as Fetcher;
  Object.assign(client, {
    async getTransactionReceipt({ hash }: { hash: Hex }) {
      assert.ok(receipts.has(hash));
      return receipts.get(hash);
    },
    async readContract(call: { address: Address; functionName: string; blockNumber: bigint; args: Hex[] }) {
      assert.equal(call.address, contract);
      assert.equal(call.functionName, "commitments");
      assert.equal(call.blockNumber, 120n);
      return state.changed ? zeroHash : commitments.get(call.args[0]);
    },
  });

  async function retain(result: Take, accountId: string, block: 119 | 120 | 121) {
    const { body } = result;
    const { ticketId, participant, revision, attemptId } = body;
    const authorizationId = digest(["recorded", accountId]);
    const ticket = { body: { ticketId, participant, communityId, operator, authorizationId,
      songHash: body.songHash, community: body.community, quoteId: body.quoteId,
      mode: body.mode, manifestSha256: body.manifestSha256, issuedAt: body.startedAt - 10 } };
    await db.batch([
      db.prepare(`INSERT INTO learning_authorizations
        (authorization_id,account_id,subject,sign_in_json,message,signature,policy_hash,policy_version,
         issued_at,state,created_at,updated_at) VALUES(?,?,?,'{}','','','',4,?,'recorded',0,0)
         ON CONFLICT(authorization_id) DO NOTHING`)
        .bind(authorizationId, accountId, participant.toLowerCase(), body.startedAt - 30),
      db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)")
        .bind("ticket:" + ticketId, JSON.stringify(ticket)),
    ]);
    const header: TerminalResult = {
      sessionId: attemptId, learner: participant, enrollmentId: authorizationId,
      song: { chainId: 6343n, posts, communityId, postId },
      contentRevision: body.manifestSha256, exercisesHash: orderedExercisesHash(body.lines.length),
      linesTotal: body.lines.length, activity: 1, grader: operator,
      scoringPolicy: hashText("scoring"), qualificationPolicy: hashText("qualification"),
      startedAt: BigInt(body.startedAt), completedAt: BigInt(body.performanceEndedAt),
      status: 1, revision, supersedes: zeroHash,
    };
    const outcomes = packOutcomes(body.lines);
    const commitment = resultCommitment(header, outcomes);
    const data = encodeFunctionData({ abi: resultsV4Abi, functionName: "publish", args: [header, outcomes] });
    const ref = ticketId + ":" + revision, hash = digest(ref);
    rows.set("ticket:" + ticketId, ticket);
    rows.set("result:" + ticketId, result);
    rows.set("ticketAuthorization:" + ticketId, { id: authorizationId, target });
    rows.set("workV2:" + ref, { signedHash: digest(result), target, data });
    rows.set("intent:record_result:" + ref, { nonce: block, to: contract, data });
    rows.set("tx:" + String(block).padStart(10, "0"), {
      ref, kind: "record_result", hash, chainId: 6343, to: contract, data,
      mined: { status: "success", block },
    });
    rows.set("publicationV2:" + ticketId, { state: "published", revision, confirmed: true });
    const event = getAbiItem({ abi: resultsV4Abi, name: "ResultPublished" });
    commitments.set(attemptId, commitment);
    receipts.set(hash, {
      transactionHash: hash, to: contract, status: "success",
      blockNumber: BigInt(block), blockHash: hashText("block-" + block),
      logs: [{
        address: contract,
        topics: encodeEventTopics({ abi: resultsV4Abi, eventName: "ResultPublished",
          args: { sessionId: attemptId, learner: participant, revision } }),
        data: encodeAbiParameters(
          [event.inputs[3], event.inputs[4], event.inputs[5], event.inputs[6]],
          [header, outcomes, commitment, operator]),
      }],
    });
  }
  return { binding, state, retain };
}
