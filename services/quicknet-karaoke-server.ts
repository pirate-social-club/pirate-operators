import { decodeEventLog, type Hex } from "viem";
import { insist } from "../packages/community/common.ts";
import {
  digest,
  verify,
  type Signed,
  type Ticket,
} from "../packages/protocol/index.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import type { KaraokeResultBody } from "../packages/protocol/payments.ts";
import {
  packOutcomes,
  resultCommitment,
} from "../packages/protocol/learning-results.ts";
import { resultsV4Abi } from "../packages/protocol/learning-results-v4.ts";
import type { PublicationProof } from "./karaoke-publication-proof.ts";
import { call } from "./service-call.ts";
import { quicknetKaraokeReads } from "./quicknet-karaoke.ts";
import { MAX_QUALIFIER_RESULTS } from "../packages/rewards/offers.ts";
import type { KaraokeEnv } from "./karaoke-community.ts";
import type { QuicknetKaraokeReader } from "./quicknet-rewards.ts";

// Installed factory adapter. An ordinary private-practice sign-in is
// insufficient. Reuse only a previously configured public V4 source.
export function authorizedKaraokeReader(
  env: KaraokeEnv,
): QuicknetKaraokeReader {
  return (input) => {
    insist(
      env.KARAOKE_SERVICE_MODE === "internal" &&
        env.KARAOKE_OPERATOR &&
        env.KARAOKE_OPERATOR_ADDRESS?.toLowerCase() ===
          input.operatorAddress.toLowerCase() &&
        env.KARAOKE_PAYMENT_CHAIN_ID === "6343" &&
        env.KARAOKE_SIGNATURE_CHAIN_ID === "6343" &&
        env.STUDY_RESULTS_V4_CONTRACT &&
        env.STUDY_RESULTS_V4_CONTRACT.toLowerCase() ===
          input.config.learningRecords.toLowerCase(),
      "reward_publication_unavailable",
      503,
    );
    return serverKaraokeReads(input, env.KARAOKE_OPERATOR);
  };
}

type Reader = ReturnType<typeof quicknetKaraokeReads>;
type Take = Signed<KaraokeResultBody>;
type Row = {
  key: string;
  ticket: string;
  owner: string | null;
  bound: string | null;
};

function serverKaraokeReads(
  input: Parameters<typeof quicknetKaraokeReads>[0],
  operator: Fetcher,
): Reader {
  const { client } = input.reads;
  const contract = input.config.learningRecords?.toLowerCase() as Hex;
  insist(
    operator &&
      typeof operator.fetch === "function" &&
      /^0x[0-9a-f]{40}$/.test(contract) &&
      BigInt(contract) > 0n &&
      typeof client.getTransactionReceipt === "function" &&
      typeof client.readContract === "function",
    "reward_publication_unavailable",
    503,
  );
  const { safe, numbered } = quicknetKaraokeReads(input);
  const mismatch = "reward_publication_mismatch";
  return {
    safe,
    numbered,
    async recover(offer, cutoff) {
      const takes: {
        postId: Hex;
        result: Take;
        publishedAt: number;
        accountId: string;
      }[] = [];
      let cursor = "ticket:";
      // ensureTicket persists this row before releasing the connection proof.
      // Only the recorded V4 authorization for that exact ticket may supply
      // the original account. Never read messages, credentials or learner history.
      for (;;) {
        const { results } = await input.db
          .prepare(
            `SELECT k.key,k.value AS ticket,a.account_id AS owner,b.account_id AS bound
 FROM karaoke_state k LEFT JOIN learning_authorizations a
 ON a.authorization_id=json_extract(k.value,'$.body.authorizationId')
 AND a.subject=lower(json_extract(k.value,'$.body.participant')) AND a.state='recorded'
 LEFT JOIN credential_bindings b ON b.namespace='moss' AND b.network=6343 AND b.subject=a.subject
 WHERE k.key>? AND k.key<'ticket;' AND json_extract(k.value,'$.body.authorizationId') IS NOT NULL
 AND lower(json_extract(k.value,'$.body.songHash'))=? AND lower(json_extract(k.value,'$.body.communityId'))=?
 AND json_extract(k.value,'$.body.issuedAt')*1000<? ORDER BY k.key LIMIT 100`,
          )
          .bind(
            cursor,
            offer.songKey.toLowerCase(),
            input.config.communityId.toLowerCase(),
            offer.cutoffAt,
          )
          .all<Row>();
        const ids = results.map((r) => r.key.slice(7));
        const reply = await call<{
          contract: Hex;
          proofs: (PublicationProof | null | "pending")[];
        }>(operator, "/karaoke-publication-proof", {
          ids,
          opensAt: offer.opensAt,
          cutoffAt: offer.cutoffAt,
        });
        insist(
          reply.contract === contract &&
            Array.isArray(reply.proofs) &&
            reply.proofs.length === ids.length,
          mismatch,
          503,
        );
        for (const [i, row] of results.entries()) {
          const proof = reply.proofs[i];
          if (proof === null) continue;
          insist(proof !== "pending", "reward_publication_pending", 409);
          const ticket = (JSON.parse(row.ticket) as Signed<Ticket>).body;
          insist(
            proof &&
              proof.contract === contract &&
              proof.ticketId === ids[i] &&
              proof.ticketId === ticket.ticketId &&
              proof.authorizationId === ticket.authorizationId &&
              ticket.operator.toLowerCase() ===
                input.operatorAddress.toLowerCase() &&
              Number.isSafeInteger(proof.block) &&
              proof.block > 0,
            mismatch,
            503,
          );
          const n = BigInt(proof.block);
          if (n > cutoff.number) continue;
          const block = await numbered(n);
          if (block.timestamp * 1000n < BigInt(offer.opensAt)) continue;
          insist(
            block.timestamp <= cutoff.timestamp &&
              (n !== cutoff.number || block.hash === cutoff.hash),
            mismatch,
            503,
          );
          insist(
            row.owner && row.owner === row.bound,
            "reward_qualifier_wallet_changed",
            409,
          );
          const receipt = await client.getTransactionReceipt({
            hash: proof.hash,
          });
          insist(
            receipt.status === "success" &&
              receipt.transactionHash === proof.hash &&
              receipt.to?.toLowerCase() === contract &&
              receipt.blockNumber === n &&
              receipt.blockHash === block.hash,
            mismatch,
            503,
          );
          const attemptId = digest(ticket.ticketId);
          const events = receipt.logs.flatMap((log) => {
            if (log.address.toLowerCase() !== contract || log.removed)
              return [];
            try {
              const event = decodeEventLog({
                abi: resultsV4Abi,
                topics: log.topics,
                data: log.data,
                strict: true,
              });
              return event.eventName === "ResultPublished" &&
                event.args.sessionId === attemptId
                ? [event.args]
                : [];
            } catch {
              return [];
            }
          });
          const event = events[0];
          insist(
            events.length === 1 &&
              event &&
              event.result.sessionId === attemptId &&
              event.learner.toLowerCase() ===
                ticket.participant.toLowerCase() &&
              event.result.learner === event.learner &&
              event.result.enrollmentId === ticket.authorizationId &&
              event.result.grader.toLowerCase() ===
                input.operatorAddress.toLowerCase() &&
              event.result.activity === 1 &&
              event.result.song.chainId === 6343n &&
              event.result.song.posts.toLowerCase() ===
                input.config.postsContract.toLowerCase() &&
              event.result.song.communityId === input.config.communityId &&
              event.result.contentRevision === ticket.manifestSha256 &&
              event.commitment ===
                resultCommitment(event.result, event.outcomes),
            mismatch,
            503,
          );
          const postId = event.result.song.postId;
          insist(
            songKeyOf({ ...event.result.song, chainId: 6343 }) ===
              ticket.songHash &&
              (await client.readContract({
                address: contract,
                abi: resultsV4Abi,
                functionName: "commitments",
                args: [attemptId],
                blockNumber: cutoff.number,
              })) === event.commitment,
            mismatch,
            503,
          );
          // Read only after public proof. Never write to the signed-out index.
          const result = await call<Take>(operator, "/result", {
            ticketId: ticket.ticketId,
          });
          insist(digest(result) === proof.signedHash, mismatch, 503);
          const body = await verify(
            result,
            "result",
            input.operatorAddress,
            6343,
          );
          insist(
            body.ticketId === ticket.ticketId &&
              body.attemptId === attemptId &&
              body.communityId === ticket.communityId &&
              body.songHash === ticket.songHash &&
              body.participant === ticket.participant &&
              body.community === ticket.community &&
              body.manifestSha256 === ticket.manifestSha256 &&
              body.mode === ticket.mode &&
              body.quoteId === ticket.quoteId &&
              body.serviceMode === "internal" &&
              body.revision === event.revision &&
              event.result.revision === body.revision &&
              BigInt(body.performanceEndedAt) === event.result.completedAt &&
              BigInt(body.startedAt) === event.result.startedAt &&
              packOutcomes(body.lines) === event.outcomes,
            mismatch,
            503,
          );
          if (
            event.result.status !== 1 ||
            body.status !== "completed" ||
            body.endedAt * 1000 < offer.opensAt ||
            body.endedAt * 1000 >= offer.cutoffAt
          )
            continue;
          takes.push({
            postId,
            result,
            publishedAt: Number(block.timestamp) * 1000,
            accountId: row.owner,
          });
          insist(
            takes.length <= MAX_QUALIFIER_RESULTS,
            "reward_entry_limit",
            409,
          );
        }
        if (results.length < 100) break;
        cursor = results[results.length - 1]!.key;
      }
      return takes;
    },
    async publishedAt() {
      // Never accept a browser candidate on this path.
      return null;
    },
  };
}
