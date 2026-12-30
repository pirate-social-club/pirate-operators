import { parseTransaction } from "viem";
import { canonical, CommunityError, hashJson, insist } from "../packages/community/common.ts";
import { preparedOperation } from "../packages/community/publication.ts";
import {
  retireUnsentVideoFee,
  unsentVideoNonce,
  type PostingPorts,
} from "../packages/community/publication-posting.ts";
import { preparePostingWithReserve } from "./posting-gas-reserve.ts";
import type { ExternalOperation } from "../packages/community/publication-store.ts";
import type { MediaRecord, VideoJournal, VideoOperation } from "../packages/community-media/contracts.ts";
import type { CommunityMedia } from "./community-media.ts";

/** One id for every signature of a video's post, so that each has its own fee. */
export const createId = ({ postId, unsentCreate }: VideoJournal) =>
  hashJson({ postId, revision: 1, ...(unsentCreate ? { replaces: unsentCreate.operation_id } : {}) });

const running = (operation: VideoOperation): ExternalOperation => ({
  ...operation,
  step: "publication",
  status: "running",
  provider_id: null,
  result_json: null,
});

/** The signature that lost its nonce and its successor are saved together. The
 * fee of the first is released on every run until then, before the next is sent. */
export async function finishCreateReplacement({ videoPost }: MediaRecord, ports: PostingPorts) {
  if (videoPost?.unsentCreate)
    await retireUnsentVideoFee(running(videoPost.unsentCreate), { ...ports, videoRevision: 1 });
}

/** Another post, such as the removal of another video, took the nonce between
 * this post's signature and its claim. The signed bytes were never sent and can
 * never be, so the same post is signed once more for the next nonce. */
export async function replaceUnsentCreate(
  service: CommunityMedia,
  record: MediaRecord,
  ports: PostingPorts,
  error: unknown,
) {
  if (
    !(error instanceof CommunityError) ||
    ![
      "publication_nonce_conflict",
      "publication_operator_not_quiescent",
      "video_transaction_pending",
      "video_fee_already_settled",
    ].includes(error.code)
  )
    throw error;
  const journal = record.videoPost!,
    current: VideoOperation & { retryAt?: number | null } = journal.operation!,
    operation = running(current);
  insist(
    ports.videoRevision === 1 &&
      record.state === "publishing" &&
      !journal.transactionHash &&
      operation.job_id === record.id &&
      operation.operation_id === createId(journal) &&
      journal.configurationRevision === ports.config.configurationRevision,
    "video_create_authority_mismatch",
    503,
  );
  const lost = await unsentVideoNonce(operation, ports, current.retryAt);
  const next: ExternalOperation = {
    ...operation,
    operation_id: createId({ ...journal, unsentCreate: current }),
    prepared_json: null,
    status: "planned",
  };
  const prepared = await preparePostingWithReserve(next, ports), { replay } = prepared;
  insist(
    replay.kind === "same_signed_transaction" &&
      parseTransaction(replay.signedTransaction).nonce! > lost,
    "video_create_nonce_not_advanced",
    409,
  );
  const { operation_id, job_id, request_json, request_hash } = next,
    signed: VideoOperation & { retryAt: null } = {
      operation_id, job_id, request_json, request_hash,
      prepared_json: canonical(preparedOperation({ ...next, prepared_json: canonical(prepared) })),
      retryAt: null,
    };
  return service.ports.repository.save(record, {
    videoPost: { ...journal, operation: signed, unsentCreate: current },
  });
}
