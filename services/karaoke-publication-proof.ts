// Read-only operator recovery. Only public receipt metadata crosses this
// boundary. The frozen job and tx journal survive lost responses and restarts.
import type { Hex } from "viem";
import {
  check,
  digest,
  type Ticket,
  type Signed,
} from "../packages/protocol/index.ts";
import type { KaraokeResultBody } from "../packages/protocol/payments.ts";
import { body, signatureChainId } from "./service-call.ts";
import type { Env } from "./runtime.ts";
import type { ResultStore } from "./learning-transactions.ts";
import { intentOf, txRow } from "./operator-tx.ts";
import type { ResultsTarget } from "./learning-contract.ts";

export type PublicationProof = {
  signedHash: Hex;
  hash: Hex;
  block: number;
  contract: Hex;
  ticketId: Hex;
  authorizationId: Hex;
};

export async function karaokePublicationRoute(
  request: Request,
  env: Env & { STUDY_PRIVATE_V5_PROFILE?: string },
  store: ResultStore,
) {
  check(
    request.method === "POST" &&
      request.url === "http://service/karaoke-publication-proof" &&
      env.SERVICE_MODE === "internal" &&
      env.STUDY_PRIVATE_V5_PROFILE === undefined &&
      signatureChainId(env) === 6343 &&
      Number(env.PAYMENT_CHAIN_ID) === 6343 &&
      env.RESULTS_V4_CONTRACT &&
      /^0x[0-9a-f]{40}$/i.test(env.RESULTS_V4_CONTRACT) &&
      BigInt(env.RESULTS_V4_CONTRACT) !== 0n,
    "reward_publication_unavailable",
  );
  const contract = env.RESULTS_V4_CONTRACT.toLowerCase() as Hex;
  const { ids, opensAt, cutoffAt } = await body<{
    ids: Hex[];
    opensAt: number;
    cutoffAt: number;
  }>(request);
  check(
    Number.isSafeInteger(opensAt) &&
      Number.isSafeInteger(cutoffAt) &&
      opensAt < cutoffAt,
    "invalid_publication_window",
  );
  check(
    Array.isArray(ids) &&
      ids.length <= 100 &&
      ids.every((id) => typeof id === "string" && /^0x[0-9a-f]{64}$/.test(id)),
    "invalid_ticket_ids",
  );
  const proofs = ids.map((id): PublicationProof | null | "pending" => {
    const pub = store.get<{
      state: string;
      revision: number;
      confirmed?: boolean;
    }>(`publicationV2:${id}`);
    if (!pub || pub.state === "private" || pub.state === "failed") return null;
    // Pre-upgrade jobs outside this offer need no signature reconstruction.
    const signed = store.get<Signed<KaraokeResultBody>>(`result:${id}`);
    check(
      signed?.body.ticketId === id && Number.isSafeInteger(signed.body.endedAt),
      "reward_publication_mismatch",
    );
    const endedAt = signed.body.endedAt * 1000;
    if (
      endedAt < opensAt ||
      endedAt >= cutoffAt ||
      signed.body.status !== "completed"
    )
      return null;
    if (pub.state !== "published" || pub.confirmed !== true) return "pending";
    const bound = store.get<{ id: Hex; target: ResultsTarget }>(
      `ticketAuthorization:${id}`,
    );
    const ticket = store.get<Signed<Ticket>>(`ticket:${id}`)?.body;
    const ref = id + ":" + pub.revision;
    const job = store.get<{
      signedHash?: Hex;
      target?: ResultsTarget;
      data: Hex;
    }>(`workV2:${ref}`);
    const intent = intentOf(store, "record_result", ref);
    const row = intent?.nonce == null ? undefined : txRow(store, intent.nonce);
    check(
      bound &&
        ticket?.authorizationId === bound.id &&
        ticket.ticketId === id &&
        ticket.communityId === env.COMMUNITY_ID &&
        ticket.operator.toLowerCase() === env.OPERATOR_ADDRESS.toLowerCase() &&
        signed.body.revision === pub.revision &&
        job?.signedHash &&
        job.signedHash === digest(signed) &&
        [bound.target, job.target].every(
          (t) =>
            t?.version === 4 &&
            t.chainId === 6343 &&
            t.contract.toLowerCase() === contract,
        ) &&
        intent?.data === job.data &&
        intent.to.toLowerCase() === contract &&
        row?.ref === ref &&
        row.kind === "record_result" &&
        row.chainId === 6343 &&
        row.to.toLowerCase() === contract &&
        row.data === job.data &&
        row.hash &&
        row.mined?.status === "success",
      "reward_publication_mismatch",
    );
    return {
      ticketId: id,
      authorizationId: bound.id,
      contract,
      signedHash: job.signedHash,
      hash: row.hash,
      block: row.mined.block,
    };
  });
  return Response.json({ contract, proofs });
}
