import { postingColumns, songPosting, type PostingColumns } from "./posting-steps.ts";
import { ALIGNMENT_RETRY_MS } from "./karaoke-auto-alignment.ts";
import { artworkKey } from "../packages/community/song-artwork-version.ts";
import { saveUploadArtist } from "./song-changes.ts";
import { CATALOG_OWNER_POLICY_VERSION } from "../packages/community/owner-policy.ts";
import { catalogObligation } from "../packages/community/catalog-outbox.ts";
import { originalRefusals } from "../packages/recognition/reservation-receipt.ts";
import {
  accountSession,
  authenticatedWrite,
  type AuthContext,
} from "../packages/community/accounts.ts";
import { CommunityError, exact, insist, jsonBody, text } from "../packages/community/common.ts";
import { SONG_ROOM } from "../packages/community/song-room.ts";
import { hasMediaRoom, mediaRoom, type MediaRoom } from "../packages/community-media/room.ts";
import {
  type Submission,
  reserveSubmission,
  reserveOwnerSubmission,
  sealSubmission,
} from "../packages/community/submissions.ts";
import { uploadAudio } from "../packages/community/uploads.ts";
import {
  removeSongArtwork,
  saveSongArtwork,
} from "../packages/community/song-artwork.ts";
import {
  reserveStem,
  uploadStem,
  requireStems,
  submissionStems,
  stemView,
  type StemSlot,
} from "../packages/community/stems.ts";
import { publicationExecutionProfile } from "../packages/community/publication-profile.ts";
import { confirmedPost } from "../packages/community/confirmed-post.ts";
import { OUTDATED_POSTED, isOutdatedPosted } from "../packages/community/outdated-posted.ts";
import { CONFIGURATION_OUTDATED, PERMISSION_RENEWED, permissionWaits } from "../packages/community/publication-permission.ts";
import { resumeUnlessWaiting } from "./publication-permission-gate.ts";
import { jobProgress } from "../packages/community/publication-store.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import type {
  CommunityUploadView,
  CommunityJobView,
} from "../packages/community/application-api.ts";
import {
  resumeFirstSongAdmission,
  type FirstSongDriverPorts,
} from "./first-song-driver.ts";

import type { PublicationWakeQueue } from "./community-jobs.ts";
import { requireCuratedOwner } from "../packages/community/curated-amendment.ts";
import { requireAuthorizedOwner, requireOwnerIdentity } from "../packages/community/owner-authorization.ts";
import {
  ownerCurated,
  ownerOnly,
} from "../packages/community/owner-policy.ts";

interface ReleaseApiEnv {
  DB: D1Database;
  MEDIA: R2Bucket;
  JOBS: PublicationWakeQueue;
  COMMUNITY_PIN_SERVICE?: { fetch(request: Request): Promise<Response> };
}
export const requireSongRoom = async (room: MediaRoom) =>
  insist(await hasMediaRoom(room, SONG_ROOM), "media_capacity_full", 429);
export interface ReleaseRuntime {
  config: CommunityConfig;
  ports: FirstSongDriverPorts;
}
export async function communityReleaseApi(
  request: Request,
  env: ReleaseApiEnv,
  context: AuthContext,
  ready: () => Promise<ReleaseRuntime>,
  reply: (body: unknown, status?: number) => Response,
  recoverOriginal:()=>Promise<ReleaseRuntime> = ready,
  /** Whether jobs wait until this new community is in a safe block. */
  awaitsSafe: () => Promise<boolean> = async () => false,
  /** Whether the chain has lost a post that was confirmed. */
  postLost: (preparedPost: string) => Promise<boolean> = async () => false,
  karaoke: boolean | (() => Promise<boolean>) = false,
) {
  const room = () => mediaRoom(env.COMMUNITY_PIN_SERVICE, context.origin);
  const url = new URL(request.url),
    upload = /^\/api\/uploads\/([a-f0-9-]{36})\/(audio|artwork|artist|seal)$/.exec(
      url.pathname,
    ),
    stem =
      /^\/api\/uploads\/([a-f0-9-]{36})\/stems(?:\/(instrumental|vocals))?$/.exec(
        url.pathname,
      ),
    item = /^\/api\/uploads\/([a-f0-9-]{36})$/.exec(url.pathname),
    job = /^\/api\/jobs\/([^/]+)(\/resume)?$/.exec(url.pathname);
  if (url.pathname !== "/api/uploads" && !upload && !job && !stem && !item) return null;
  insist(!url.search, "invalid_request", 400);
  const read = request.method === "GET",
    session = read
      ? await accountSession(request, env.DB, context)
      : await authenticatedWrite(request, env.DB, context);
  const expected = request.headers.get("x-pirate-song-revision");
  if (item) {
    insist(read,"method_not_allowed",405);
    // Read the display override and draft together on the primary.
    const row = await env.DB.withSession("first-primary").prepare(
      `SELECT s.*,json_extract(k.value,'$.artist') AS artist
       FROM media_submissions s LEFT JOIN karaoke_state k ON k.key=?||s.post_id
       WHERE s.submission_id=? AND s.account_id=?`,
    ).bind(`publicSong:${context.communityId}:`, item[1]!, session.account_id)
      .first<Submission & { artist: string | null }>();
    insist(row,"submission_not_found",404);
    if(row.upload_state==="uploaded"||row.upload_state==="sealed"){
      const head=await env.MEDIA.head(row.object_key);
      insist(head && head.etag===row.object_etag && head.size===row.audio_bytes &&
        head.customMetadata?.sha256===row.audio_sha256,"sealed_media_missing_or_changed",409);
    }
    const { draftArtwork, draftChoices } = JSON.parse(row.metadata_json);
    const choices = {
      artist: row.artist,
      artwork: draftArtwork?.sha256 ?? null,
      // The database and the media store may have been restored separately.
      artworkMissing: !!draftArtwork &&
        !(await env.MEDIA.head(artworkKey(context.communityId, row.post_id, draftArtwork))),
      revision: draftChoices?.revision ?? "initial",
      artistRemoved: draftChoices?.artistRemoved === 1,
      artworkRemoved: draftChoices?.artworkRemoved === 1,
    };
    return reply({submissionId:row.submission_id,postId:row.post_id,state:row.upload_state,
      ...(row.upload_state === "sealed" ? {} : { choices }),
      audioSha256:row.audio_sha256,audioBytes:row.audio_bytes,objectEtag:row.object_etag});
  }
  if (stem) {
    // Private attachments remain authorized by the original account ownership.
    // Publication-owner adoption is separately gated on both completed seals.
    const id = stem[1]!,
      slot = stem[2] as StemSlot | undefined;
    const owned = await env.DB.prepare(
      "SELECT submission_id FROM media_submissions WHERE submission_id=? AND account_id=?",
    )
      .bind(id, session.account_id)
      .first();
    insist(owned, "submission_not_found", 404);
    if (!slot) {
      insist(read, "method_not_allowed", 405);
      return reply({ stems: stemView(await submissionStems(env.DB, id)) });
    }
    if (request.method === "POST") {
      const row = await reserveStem(
        env.DB,
        session.account_id,
        id,
        slot,
        await jsonBody(request),
      );
      return reply({ stem: stemView([row])[0] }, 201);
    }
    insist(request.method === "PUT", "method_not_allowed", 405);
    return reply(
      await uploadStem(
        env.DB,
        env.MEDIA,
        session.account_id,
        id,
        slot,
        request,
        Date.now(),
        room,
      ),
    );
  }
  if (url.pathname === "/api/uploads" && read) {
    const rows = await env.DB.prepare(
      "SELECT s.submission_id,s.post_id,s.metadata_json,COALESCE(j.phase,s.upload_state) AS state,j.job_id FROM media_submissions s LEFT JOIN publication_jobs j ON j.submission_id=s.submission_id WHERE s.account_id=? ORDER BY s.created_at DESC,s.submission_id DESC LIMIT 20",
    )
      .bind(session.account_id)
      .all<{
        submission_id: string;
        post_id: string;
        metadata_json: string;
        state: string;
        job_id: string | null;
      }>();
    const uploads: CommunityUploadView[] = rows.results.map((r) => ({
      submissionId: r.submission_id,
      postId: r.post_id,
      title: JSON.parse(r.metadata_json).title,
      state: r.state,
      jobId: r.job_id,
    }));
    return reply({ uploads });
  }
  if (job) {
    const id = text(decodeURIComponent(job[1]!), 128);
    insist(/^[A-Za-z0-9:_-]+$/.test(id), "invalid_job_identity", 400);
    const detailed = read && request.headers.get("x-pirate-posting-steps") === "1";
    const align = detailed && (typeof karaoke === "function" ? await karaoke() : karaoke);
    const owned = await env.DB.prepare(
      `SELECT j.job_id,j.submission_id,s.post_id,s.metadata_json,j.phase,j.error_code,j.attempts,j.authority_json,j.progress_json,
        ${detailed ? postingColumns(align) : ""}
        (SELECT p.prepared_json FROM external_operations p WHERE p.job_id=j.job_id AND p.step='publication') AS post_json,
        ${confirmedPost("j")} AS on_chain FROM publication_jobs j JOIN media_submissions s ON s.submission_id=j.submission_id WHERE j.job_id=? AND s.account_id=?`,
    )
      .bind(...(align ? [Date.now() - ALIGNMENT_RETRY_MS] : []), id, session.account_id)
      .first<PostingColumns & {
        job_id: string;
        submission_id: string;
        post_id: string;
        metadata_json:string;
        phase: string;
        error_code: string | null;
        attempts: number;
        authority_json: string;
        progress_json: string;
        post_json: string | null;
        on_chain: number;
      }>();
    insist(owned, "publication_job_not_found", 404);
    if (job[2]) {
      insist(
        request.method === "POST" && owned.phase === "uncertain" && !(await isOutdatedPosted(env.DB, id)),
        "job_not_reconcilable",
        409,
      );
      // Refused before anything is asked. The write below checks it again.
      if (permissionWaits.has(owned.error_code ?? "")) throw new CommunityError(owned.error_code!, 409);
      exact(await jsonBody(request), []);
      const runtime = await recoverOriginal();
      if (ownerOnly(runtime.config.policies.admission)) {
        insist(
          runtime.ports.ownerAuthorization !== undefined,
          "owner_authorization_unavailable",
          503,
        );
        await requireOwnerIdentity(runtime.ports.ownerAuthorization,runtime.config,session.wallet,runtime.ports.ownerVerification);
      } else await requireCuratedOwner(env.DB, runtime.config, session.wallet);
      await resumeFirstSongAdmission(runtime.ports, id);
      await resumeUnlessWaiting(env.DB, id, session.account_id);
      await env.JOBS.send({ jobId: id });
      return reply({ resuming: true });
    }
    insist(read, "method_not_allowed", 405);
    // Preserve the obligation for audit without advertising another wake for a terminal refusal.
    const refused=owned.phase==="failed" && owned.error_code!==null && [CONFIGURATION_OUTDATED,PERMISSION_RENEWED,...originalRefusals].includes(owned.error_code);
    const obligation=!refused && JSON.parse(owned.metadata_json).acceptedPolicy===CATALOG_OWNER_POLICY_VERSION ? await catalogObligation(env.DB,id) : null;
    const report = (job: typeof owned) => {
      if (detailed) return songPosting(job);
      const progress = jobProgress(job);
      return progress ? { progress } : {};
    };
    // Posted under an earlier configuration, with its catalogue entry still
    // open: saved, not shown yet, and never to be posted again.
    const posted = (!obligation || obligation.state!=="complete") && await isOutdatedPosted(env.DB,id);
    // Asked only while nothing has started the song: usually that is seconds.
    const waitsForBlock = !owned.attempts && !owned.error_code && await awaitsSafe().catch(() => false);
    // The network replaced the block of its post. The site sends it again, so
    // for its author the song is being posted, and nothing is asked of them.
    if (owned.post_json && !["failed", "held"].includes(owned.phase) &&
        owned.on_chain && await postLost(owned.post_json)) {
      const reposting = { ...owned, phase: "publication", error_code: null, on_chain: 0 };
      return reply({
        schema: "pirate.publication-job-view/1",
        jobId: owned.job_id,
        submissionId: owned.submission_id,
        postId: owned.post_id,
        phase: reposting.phase,
        errorCode: null,
        ...report(reposting),
        resumable: false,
      } satisfies CommunityJobView);
    }
    const view: CommunityJobView = {
      schema: "pirate.publication-job-view/1",
      jobId: owned.job_id,
      submissionId: owned.submission_id,
      postId: owned.post_id,
      phase: owned.phase,
      errorCode: waitsForBlock ? "community_registration_confirming" : posted ? OUTDATED_POSTED : owned.error_code ?? (obligation && obligation.state!=="complete" ? "catalog_pending" : null),
      ...(obligation ? {catalog:{state:obligation.state==="complete" ? "complete" as const : "pending" as const,stage:obligation.state}} : {}),
      ...report(owned),
      ...(owned.on_chain ? { posted: true as const } : {}),
      resumable: owned.phase === "uncertain" && !posted && !permissionWaits.has(owned.error_code ?? ""),
    };
    return reply(view);
  }
  if (upload?.[2] === "audio") {
    insist(request.method === "PUT", "method_not_allowed", 405);
    return reply(
      await uploadAudio(
        env.DB,
        env.MEDIA,
        session.account_id,
        upload[1]!,
        request,
        Date.now(),
        room,
      ),
    );
  }
  if (upload?.[2] === "artwork") {
    insist(
      request.method === "PUT" || request.method === "DELETE",
      "method_not_allowed",
      405,
    );
    return reply(
      request.method === "PUT"
        ? await saveSongArtwork(
            env.DB,
            env.MEDIA,
            context.communityId,
            session.account_id,
            upload[1]!,
            request,
            expected,
          )
        : await removeSongArtwork(
            env.DB,
            env.MEDIA,
            context.communityId,
            session.account_id,
            upload[1]!,
            expected,
          ),
    );
  }
  if (upload?.[2] === "artist") {
    insist(request.method === "PUT", "method_not_allowed", 405);
    return reply(
      await saveUploadArtist(env.DB, context.communityId, session.account_id, upload[1]!, await jsonBody(request, 4096), expected),
    );
  }
  insist(request.method === "POST", "method_not_allowed", 405);
  const { config, ports } = await ready(),
    profile = {
      chainId: config.chainId,
      communityId: config.communityId,
      postsContract: config.postsContract,
      configurationRevision: config.configurationRevision,
      publisher: config.publisher,
      moderationSigner: config.policies.moderationSigner,
      execution: publicationExecutionProfile(ports),
      ...(config.policies.recognition ? {recognition:config.policies.recognition,communityOrigin:config.app.origin} : {}),
    };
  // Under the unregistered owner policy only the controller-authorized owner
  // wallet may reserve or seal, checked before any reservation or paid work.
  const owner = ownerOnly(config.policies.admission);
  if (owner)
    insist(
      ports.ownerAuthorization !== undefined,
      "owner_authorization_unavailable",
      503,
    );
  const ownerAuthorization = owner
    ? await requireAuthorizedOwner(
        ports.ownerAuthorization,
        config,
        session.wallet,
        undefined, ports.ownerVerification,
      )
    : undefined;
  if (!owner) await requireCuratedOwner(env.DB, config, session.wallet);
  if (url.pathname === "/api/uploads") {
    insist(
      !ownerCurated(config.policies.admission),
      "owner_release_already_submitted",
      409,
    );
    const body = await jsonBody(request),
      key = request.headers.get("idempotency-key") ?? "";
    // Before anything is stored, so that a song does not stop half way.
    await requireSongRoom(room);
    if (ownerAuthorization) await requireAuthorizedOwner(ports.ownerAuthorization,config,session.wallet,undefined,ports.ownerVerification);
    const row = ownerAuthorization
      ? await reserveOwnerSubmission(
          env.DB,
          session,
          profile,
          ownerAuthorization,
          body,
          key,
        )
      : await reserveSubmission(env.DB, session, profile, body, key);
    return reply(
      {
        submissionId: row.submission_id,
        postId: row.post_id,
        state: row.upload_state,
      },
      201,
    );
  }
  insist(upload?.[2] === "seal", "not_found", 404);
  exact(await jsonBody(request), []);
  await requireStems(env.DB, env.MEDIA, upload[1]!);
  if (ownerAuthorization) await requireAuthorizedOwner(ports.ownerAuthorization,config,session.wallet,undefined,ports.ownerVerification);
  const sealed = await sealSubmission(
    env.DB,
    env.MEDIA,
    session,
    profile,
    upload[1]!,
    Date.now(),
    ownerAuthorization,
    expected,
  );
  await env.JOBS.send({ jobId: sealed.jobId });
  return reply(sealed, 202);
}
