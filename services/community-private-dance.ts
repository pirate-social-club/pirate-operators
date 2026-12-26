import type { Hex } from "viem";
import {
  activeCommunityAccount,
  createDancePrivateCatalogue,
  danceConfigurationFence,
  publicClipController,
  type DancePrivatePolicyV2,
} from "./dance-private-catalogue.ts";
import { DancePrivateReviewService } from "./dance-private-review.ts";
import type { DancePrivateVerdictPublisher } from "./dance-private-verdict-publisher.ts";
import type { DancePrivateActor } from "./dance-private-session.ts";
import { projectReadyMediaRoutineSelection } from "./dance-reference-selection.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import type { PublicReadPorts } from "./community-public.ts";
import type { KeptSongProofs } from "./kept-song-proof.ts";
import { DanceSource3Bindings as Source3 } from "./dance-source3-bindings.ts";
import type { DanceReferenceAccess } from "./dance-selected-catalogue.ts";
import {
  accountSession,
  authenticatedWrite,
  type AuthContext,
} from "../packages/community/accounts.ts";
import { CommunityError, insist } from "../packages/community/common.ts";
import {
  PUBLIC_POSTING_UNDECIDED,
  type MediaActor,
  type MediaRecord,
} from "../packages/community-media/contracts.ts";
import { BoundMediaProcessor } from "../packages/community-media/processor-transport.ts";
import { MediaRepository } from "../packages/community-media/repository.ts";
import {
  DANCE_PRIVATE_MEDIA_POLICY,
  type DanceFence,
  type DancePorts,
} from "../packages/dance/contracts.ts";
import { DanceStore } from "../packages/dance/store.ts";
import { CommunityMedia, type PublicClipReuse } from "./community-media.ts";
import { communityMediaApi } from "./community-media-api.ts";
import type { CommunityMediaPorts } from "./community-media-ports.ts";
import { danceCommunityApi } from "./dance-community-api.ts";
import {
  dancePrivatePlaybackAuthority,
  integratedDanceMedia,
} from "./dance-media-integration.ts";
import { DanceReviewService } from "./dance-review.ts";
import type { DanceSelectedCatalogue } from "./dance-production.ts";
import type { DanceSource3Bindings } from "./dance-source3-bindings.ts";
import {
  classifyDanceGuardRefusal,
  type PrivateMediaRetentionLookup,
} from "./dance-guard-refusal.ts";
import type { MediaIntent } from "../packages/community-media/contracts.ts";
import { MAX_MEDIA_BYTES, readMediaBody } from "../packages/community-media/validation.ts";
import type { CommunityDanceCapability } from "../packages/community/application-api.ts";
import type { RequestTiming } from "./request-timing.ts";
import type { CoinReceiptHooks } from "./community-coin.ts";

/** Account authority is separate from the song and consent checks. This port uses
 * a signed-in community account (an account row with a MOSS 6343 binding, made
 * at sign-in). There is no join or palm gate. The dancer's opt-in and the
 * owner's Pass gate Dance release. */
const SIGNED_IN_ACCOUNT_PUBLIC_POSTING = Object.freeze({
  allowed: true,
  reason: "active_member",
});

export type PrivateMediaJob = {
  kind: "community-media/1";
  communityId: string;
  mediaId: string;
};
export type CommunityQueueJob =
  | { kind?: "publication"; jobId: string; revision?: number }
  | PrivateMediaJob;

export class CommunityPrivateDance {
  readonly communityId: string;
  readonly media: CommunityMedia;
  private readonly legacyDance: DancePorts | null;
  readonly privateV2?: ReturnType<typeof createDancePrivateCatalogue>;
  get dance(): DancePorts { insist(this.legacyDance, "dance_legacy_runtime_unavailable", 503); return this.legacyDance; }
  readonly db: D1Database;
  readonly catalogue?: DanceSelectedCatalogue;
  readonly source3?: DanceSource3Bindings;
  readonly current?: () => Promise<void>;
  private readonly sweepCurrent?: () => Promise<void>;
  readonly hasPublicPosting: boolean;
  private readonly publicConfigurationFence?: () => Promise<DanceFence>;
  private readonly now?: () => number;
  private readonly verdictPublisher?: DancePrivateVerdictPublisher;
  constructor(input: {
    db: D1Database;
    bucket: R2Bucket;
    communityId: AuthContext["communityId"];
    /** Managed service binding; there is no client-selected processor origin. */
    renderer: Pick<Fetcher, "fetch">;
    dance?: Omit<DancePorts, "media">;
    privateV2?: ReturnType<typeof createDancePrivateCatalogue>;
    /** Marks the public-only runtime: public clips and published verdicts. */
    publicConfigurationFence?: () => Promise<DanceFence>;
    /** Who may take a public clip down there. */
    publicVideoOperator?: ReturnType<typeof createDancePrivateCatalogue>["publicVideoOperator"];
    catalogue?: DanceSelectedCatalogue;
    source3?: DanceSource3Bindings;
    current?: () => Promise<void>;
    /** Check used by scheduled sweeps when the caller just verified configuration. */
    sweepCurrent?: () => Promise<void>;
    active: CommunityMediaPorts["active"];
    song: CommunityMediaPorts["song"];
    songByPostId?: CommunityMediaPorts["songByPostId"];
    reservation: NonNullable<CommunityMediaPorts["privateReservation"]>;
    preview(actor: MediaActor, media: MediaRecord): Promise<boolean>;
    /** Explicit public-video port override for harnesses. The installed private-v2
     * runtime needs none: it admits every signed-in account (no join gate) with
     * no per-member grant. Other runtimes stay undecided without an override. */
    video?: CommunityMediaPorts["video"];
    room?: CommunityMediaPorts["room"];
    diskRoom?: CommunityMediaPorts["diskRoom"];
    owner?: CommunityMediaPorts["owner"];
    publicPosting?: CommunityMediaPorts["publicPosting"];
    onRoutineReady?: CommunityMediaPorts["onRoutineReady"];
    enqueue(job: PrivateMediaJob, options?: { delaySeconds: number }): Promise<void>;
    background?: CommunityMediaPorts["background"];
    now?: () => number;
    verdictPublisher?: DancePrivateVerdictPublisher;
    /** Local-verification-only opt-in for simulated verdict publication; never set in production wiring. */
    allowLocalSimulatedVerdictPublisher?: boolean;
  }) {
    insist(
      input.dance || input.privateV2 || input.publicConfigurationFence,
      "dance_runtime_unavailable",
      503,
    );
    if (input.verdictPublisher) {
      insist(
        input.verdictPublisher.mode === "canonical-chain/1" ||
          input.allowLocalSimulatedVerdictPublisher === true,
        "dance_simulated_verdict_publisher_forbidden",
        503,
      );
    }
    this.privateV2 = input.privateV2;
    this.publicConfigurationFence = input.publicConfigurationFence;
    this.db = input.db;
    this.communityId = input.communityId;
    this.catalogue = input.catalogue;
    this.source3 = input.source3;
    this.current = input.current;
    this.sweepCurrent = input.sweepCurrent;
    this.hasPublicPosting =
      input.publicPosting !== undefined || input.privateV2 !== undefined;
    this.now = input.now;
    this.verdictPublisher = input.verdictPublisher;
    const store = new DanceStore(input.db);
    const denied = (error: unknown) =>
      error instanceof CommunityError &&
      [401, 403, 404, 409, 410].includes(error.status);
    this.media = new CommunityMedia({
      repository: new MediaRepository(input.db, input.communityId),
      bucket: input.bucket,
      now: input.now ?? Date.now,
      active: input.active,
      song: input.song,
      songByPostId: input.songByPostId,
      async privateReservation(actor, intent, song) {
        const fence = await input.reservation(actor, intent, song);
        insist(
          fence &&
            typeof fence.sql === "string" &&
            fence.sql.trim() &&
            Array.isArray(fence.values),
          "media_reservation_fence_unavailable",
          503,
        );
        return fence;
      },
      video: input.video,
      room: input.room,
      diskRoom: input.diskRoom,
      owner: input.owner,
      publicPosting:
        input.publicPosting ??
        (input.privateV2
          ? async () => SIGNED_IN_ACCOUNT_PUBLIC_POSTING
          : async () => PUBLIC_POSTING_UNDECIDED),
      privateReviewPolicy: DANCE_PRIVATE_MEDIA_POLICY,
      onRoutineReady: input.onRoutineReady,
      processor: new BoundMediaProcessor(input.renderer),
      background: input.background,
      enqueue: (mediaId, delaySeconds) =>
        input.enqueue(
          {
            kind: "community-media/1",
            communityId: this.communityId,
            mediaId,
          },
          delaySeconds === undefined ? undefined : { delaySeconds },
        ),
      async reviewAuthority(actor, media) {
        if ((!media.submissionId && media.purpose !== "public-feed") || actor.accountId === media.accountId)
          return false;
        if (input.privateV2) {
          return DancePrivateReviewService.reviewAuthority({
            db: input.db,
            communityId: input.communityId,
            catalogue: input.privateV2,
            actor,
            media,
            now: input.now,
          });
        }
        if (input.publicVideoOperator)
          return DancePrivateReviewService.publicClipAuthority({
            db: input.db,
            communityId: input.communityId,
            operator: input.publicVideoOperator,
            actor,
            media,
          });
        if (!media.submissionId) return false;
        try {
          const review = await store.review(media.submissionId);
          if (!dance || review.receipt.mediaId !== media.id || review.localDenied)
            return false;
          const access = await dance.permissions.read(actor.accountId, review);
          await store.assertAccess(review, access.fences);
          return true;
        } catch (error) {
          if (denied(error)) return false;
          throw error;
        }
      },
      privatePlaybackAuthority: (actor, media) => playback(actor, media),
    });
    this.legacyDance = input.dance ? { ...input.dance, media: integratedDanceMedia(this.media, input.source3) } : null;
    const dance = this.legacyDance ? new DanceReviewService(store, this.legacyDance, this.communityId) : null;
    const playback = dance
      ? dancePrivatePlaybackAuthority(dance, input.preview)
      : input.privateV2 && input.source3
        ? (actor: MediaActor, media: MediaRecord) =>
            DancePrivateReviewService.playbackAuthority({
              db: input.db,
              communityId: input.communityId,
              catalogue: input.privateV2!,
              source3: input.source3!,
              actor,
              media,
              now: input.now,
            })
        : async (actor: MediaActor, media: MediaRecord) =>
            !media.submissionId && input.preview(actor, media);
  }

  /** With `reuse`, a public clip is answered from proofs that were closed when
   * they were made, so this answer has no chain read of its own to close. */
  async fetch(
    request: Request,
    context: AuthContext,
    headers: Headers,
    reuse?: PublicClipReuse,
    measure: RequestTiming["measure"] = (_name, work) => work(),
    coinReceipts?: CoinReceiptHooks,
  ) {
    this.media.reuse = reuse;
    try {
      return await this.answer(
        request,
        context,
        headers,
        reuse,
        measure,
        coinReceipts,
      );
    } finally {
      this.media.reuse = undefined;
    }
  }
  private async answer(
    request: Request,
    context: AuthContext,
    headers: Headers,
    reuse: PublicClipReuse | undefined,
    measure: RequestTiming["measure"],
    coinReceipts?: CoinReceiptHooks,
  ) {
    /** Whether the community is still the one this answer began with. */
    const check = async (name: string) => { await measure(name, async () => this.current?.()); };
    await check("dance_opening");
    insist(
      context.communityId === this.communityId,
      "media_wrong_community",
      403,
    );
    const dance = await danceCommunityApi(
      request,
      {
        db: this.db,
        dance: this.legacyDance ?? undefined,
        catalogue: this.catalogue,
        privateV2: this.privateV2,
        publicConfigurationFence: this.publicConfigurationFence,
        media: this.media,
        source3: this.source3,
        now: this.now,
        verdictPublisher: this.verdictPublisher,
        measure,
        coinReceipts,
      },
      context,
      headers,
    );
    if (dance) { await check("dance_closing"); return dance; }
    let guardAccountId: string | null = null;
    let guardCaptureId: string | null = null;
    let guardPrivateMedia: PrivateMediaRetentionLookup | null = null;
    const response = await communityMediaApi(request, this.media, {
      origin: context.origin,
      mapError: (error) =>
        classifyDanceGuardRefusal({
          db: this.db,
          store: new DanceStore(this.db),
          communityId: this.communityId,
          accountId: guardAccountId,
          captureId: guardCaptureId,
          privateMedia: guardPrivateMedia,
          error,
        }),
      actor: async (r, write) => {
        try {
          const session = write
            ? await authenticatedWrite(r, this.db, context)
            : await accountSession(r, this.db, context);
          const actor = { accountId: session.account_id };
          guardAccountId = actor.accountId;
          const expectedAccount = r.headers.get("x-dance-account");
          if (this.publicConfigurationFence && expectedAccount !== null)
            insist(expectedAccount === actor.accountId, "dance_account_changed", 409);
          if (this.source3) {
            if (expectedAccount !== null)
              insist(expectedAccount === actor.accountId, "dance_account_changed", 409);
            const pathname = new URL(r.url).pathname;
            if (r.method === "POST" && pathname === "/api/media") {
              const bytes = await readMediaBody(r.clone(), 8192);
              let intent: MediaIntent;
              try { intent = JSON.parse(new TextDecoder().decode(bytes)); }
              catch { throw new CommunityError("invalid_media_intent"); }
              insist(intent && typeof intent === "object", "invalid_media_intent");
              if (intent.purpose === "private-review") {
                insist(expectedAccount === actor.accountId, "dance_account_changed", 409);
                const id = r.headers.get("x-dance-capture-id"), hash = r.headers.get("x-dance-capture-hash");
                insist(id && hash, "dance_source3_capture_witness_missing", 403);
                guardCaptureId = id;
                await this.source3.bindIntent(actor, id, hash, intent);
              }
            } else {
              const recordMatch = /^\/api\/media\/([a-f0-9-]{36})(?:\/(playback))?(?:\/|$)/.exec(pathname);
              if (recordMatch) {
                const isBrowserPlayback =
                  (r.method === "GET" || r.method === "HEAD") &&
                  recordMatch[2] === "playback";
                if (isBrowserPlayback) {
                  guardPrivateMedia = {
                    communityId: this.communityId,
                    accountId: actor.accountId,
                    mediaId: recordMatch[1]!,
                  };
                }
                const existing = await this.media.ports.repository.get(recordMatch[1]!).catch(() => null);
                if (existing?.purpose === "private-review" && !isBrowserPlayback)
                  insist(expectedAccount === actor.accountId, "dance_account_changed", 409);
              }
            }
          }
          return actor;
        } catch (error) {
          if (!write && error instanceof CommunityError && error.status === 401)
            return null;
          if (!write && error instanceof CommunityError && error.code === "account_blocked") {
            const playbackId = /^\/api\/media\/([a-f0-9-]{36})\/playback$/.exec(new URL(r.url).pathname)?.[1];
            if (playbackId) {
              const clip = await this.media.ports.repository.get(playbackId).catch(() => null);
              if (clip?.purpose === "public-feed") return null;
            }
          }
          throw error;
        }
      },
    });
    // A removal is saved by now. A chain that fails or moves on after that must
    // not make the answer late or say that it did not happen.
    const removal = request.method === "DELETE" || new URL(request.url).pathname.endsWith("/revoke");
    if (!reuse && !(removal && response?.ok)) await check("dance_closing");
    return response;
  }

  async process(job: PrivateMediaJob) {
    await this.current?.();
    insist(
      job.kind === "community-media/1" &&
        job.communityId === this.communityId &&
        /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(
          job.mediaId,
        ),
      "media_job_scope_changed",
      409,
    );
    await this.media.process(job.mediaId);
    await this.current?.();
  }

  /** The only scheduled work that needs no Dance policy. */
  async finishPublicRemovals(options?: { reuseConfiguration?: boolean }) {
    const sweep =
      options?.reuseConfiguration && this.sweepCurrent
        ? this.sweepCurrent
        : this.current;
    const removals =
      await this.media.ports.repository.unfinishedPublicRemovals(10);
    if (!removals.length) {
      await sweep?.();
      return;
    }
    await this.current?.();
    for (const record of removals) await this.media.erase(record);
    await this.current?.();
  }
  /** Fails while uploads are refused for want of space. */
  requireSpace() {
    return this.media.requireSpace();
  }
  async tick(options?: { reuseConfiguration?: boolean }) {
    const sweep =
      options?.reuseConfiguration && this.sweepCurrent
        ? this.sweepCurrent
        : this.current;
    await sweep?.();
    const previous = await this.db
      .prepare(
        "SELECT after_id,revision FROM community_media_recovery WHERE community_id=?",
      )
      .bind(this.communityId)
      .first<{ after_id: string; revision: number }>();
    const after = (await this.media.recover(previous?.after_id)) ?? "";
    await sweep?.();
    if (previous) {
      await this.db
        .prepare(
          "UPDATE community_media_recovery SET after_id=?,revision=revision+1 WHERE community_id=? AND revision=?",
        )
        .bind(after, this.communityId, previous.revision)
        .run();
    } else {
      await this.db
        .prepare(
          "INSERT INTO community_media_recovery VALUES(?,?,0) ON CONFLICT DO NOTHING",
        )
        .bind(this.communityId, after)
        .run();
    }
    if (this.privateV2 && this.verdictPublisher) {
      const decisionCursorKey = `dance-decisions:${this.communityId}`;
      const previousDecision = await this.db
        .prepare(
          "SELECT after_id,revision FROM community_media_recovery WHERE community_id=?",
        )
        .bind(decisionCursorKey)
        .first<{ after_id: string; revision: number }>();
      const decisionResult =
        await DancePrivateReviewService.reconcilePendingDecisions({
          db: this.db,
          communityId: this.communityId,
          catalogue: this.privateV2,
          media: this.media,
          verdictPublisher: this.verdictPublisher,
          now: this.now,
          current: sweep,
          actionCurrent: this.current,
          afterReviewId: previousDecision?.after_id,
        });
      const afterCheck = decisionResult.scanned > 0 ? this.current : sweep;
      await afterCheck?.();
      if (previousDecision) {
        await this.db
          .prepare(
            "UPDATE community_media_recovery SET after_id=?,revision=revision+1 WHERE community_id=? AND revision=?",
          )
          .bind(
            decisionResult.nextAfterReviewId,
            decisionCursorKey,
            previousDecision.revision,
          )
          .run();
      } else {
        await this.db
          .prepare(
            "INSERT INTO community_media_recovery VALUES(?,?,0) ON CONFLICT DO NOTHING",
          )
          .bind(decisionCursorKey, decisionResult.nextAfterReviewId)
          .run();
      }
      await afterCheck?.();
    }
  }

  async danceCapability(verifyCurrent = true): Promise<CommunityDanceCapability | null> {
    if (verifyCurrent) await this.current?.();
    if (this.privateV2) {
      if (!(await this.privateV2.hostReady())) return null;
      return {
        version: "pirate.dance-capability/2",
        communityId: this.communityId,
        captureProfile: "private-v2",
        media: {
          version: "pirate.community-media/1",
          purpose: "private-review",
          policyVersion: "pirate.dance-private/1",
          maximumBytes: MAX_MEDIA_BYTES,
        },
      };
    }
    if (this.catalogue) {
      const host = await this.db
        .prepare("SELECT 1 AS ready FROM dance_host_context WHERE community_id=?")
        .bind(this.communityId)
        .first<{ ready: number }>();
      if (!host) return null;
      return {
        version: "pirate.dance-capability/1",
        communityId: this.communityId,
        media: {
          version: "pirate.community-media/1",
          purpose: "private-review",
          policyVersion: "pirate.dance-private/1",
          maximumBytes: MAX_MEDIA_BYTES,
        },
      };
    }
    return null;
  }
}

/** What anyone may see, and taking it down again: the public feed, public clips
 * and published verdicts. They were published under their own configuration
 * revision and are proved against it, so a later revision without its Dance
 * policy does not hide them. A clip that can be watched can be removed, by its
 * author or the community's present controller. This runtime holds no policy and
 * refuses everything private or new. */
export function createPublicDanceRuntime(input: {
  db: D1Database;
  bucket: R2Bucket;
  config: CommunityConfig;
  song: CommunityMediaPorts["song"];
  video: NonNullable<CommunityMediaPorts["video"]>;
  room?: CommunityMediaPorts["room"];
  /** Read from the chain for this very request, never a kept answer. */
  freshConfiguration: () => Promise<CommunityConfig>;
  current: () => Promise<void>;
  sweepCurrent?: () => Promise<void>;
  background?: CommunityMediaPorts["background"];
  now?: () => number;
}) {
  const { db, bucket, song, video, room, freshConfiguration, current, sweepCurrent, background, now } = input,
    config = structuredClone(input.config);
  const refuse = async (): Promise<never> => {
    throw new CommunityError("dance_runtime_unavailable", 503);
  };
  return new CommunityPrivateDance({
    db,
    bucket,
    communityId: config.communityId,
    publicConfigurationFence: () => danceConfigurationFence(db, config),
    publicVideoOperator: (actor) =>
      publicClipController({ db, config, currentConfiguration: freshConfiguration }, actor),
    active: (actor) => activeCommunityAccount(db, actor),
    song,
    // Showing and removing need the video port. Publishing is refused here too.
    video: { ...video, freshConfiguration, publishingAvailable: () => false },
    room,
    publicPosting: async () => SIGNED_IN_ACCOUNT_PUBLIC_POSTING,
    current,
    sweepCurrent,
    background,
    now,
    renderer: { fetch: refuse },
    reservation: refuse,
    preview: async () => false,
    enqueue: refuse,
  });
}

/** Explicit fresh private profile. Same media service, tables, queue protocol,
 * processor and R2 objects; no V4 placeholder or second recorder pipeline. */
export function createPrivatePracticeDance(input:{db:D1Database;bucket:R2Bucket;config:CommunityConfig;reads:PublicReadPorts;
  policy:DancePrivatePolicyV2;referenceAccess?:DanceReferenceAccess;keptSongs?:KeptSongProofs;renderer:Pick<Fetcher,"fetch">;
  song?:CommunityMediaPorts["song"];songByPostId?:CommunityMediaPorts["songByPostId"];
  video?:CommunityMediaPorts["video"];room?:CommunityMediaPorts["room"];diskRoom?:CommunityMediaPorts["diskRoom"];
  publicPosting?:CommunityMediaPorts["publicPosting"];currentConfiguration?:()=>Promise<CommunityConfig>;
  operator?:(actor:DancePrivateActor)=>Promise<{allowed:boolean;fences:readonly import("../packages/dance/contracts.ts").DanceFence[]}>;
  verdictPublisher?:DancePrivateVerdictPublisher;
  /** Local-verification-only opt-in for simulated verdict publication; never set in production wiring. */
  allowLocalSimulatedVerdictPublisher?:boolean;
  background?:CommunityMediaPorts["background"];
  current?:()=>Promise<void>;sweepCurrent?:()=>Promise<void>;enqueue(job:PrivateMediaJob,options?:{delaySeconds:number}):Promise<void>;now?:()=>number}) {
  const capturedConfig=structuredClone(input.config);
  const ensureReference = input.verdictPublisher?.ensureReference
    ? (ref: Parameters<NonNullable<DancePrivateVerdictPublisher["ensureReference"]>>[0]) =>
        input.verdictPublisher!.ensureReference!(ref)
    : undefined;
  const catalogue=createDancePrivateCatalogue({...input,config:capturedConfig,verdictSourcePin:input.verdictPublisher?.source,ensureReference});
  const source3=new Source3({db:input.db,communityId:capturedConfig.communityId,privateV2:{current:(actor,capture)=>catalogue.mediaAccess(actor,capture)}});
  return new CommunityPrivateDance({db:input.db,bucket:input.bucket,communityId:capturedConfig.communityId,renderer:input.renderer,
    privateV2:catalogue,source3,current:input.current,sweepCurrent:input.sweepCurrent,active:actor=>catalogue.active(actor),
    song:input.song ?? ((key,revision)=>catalogue.publishedSong(key,revision)),songByPostId:input.songByPostId,
    reservation:(actor,intent,song)=>source3.reservation(actor,intent,song),preview:(actor,media)=>source3.preview(actor,media),
    video:input.video,room:input.room,diskRoom:input.diskRoom,
    owner:async()=>(await input.db.prepare("SELECT account_id FROM credential_bindings WHERE namespace='moss' AND network=6343 AND subject=?")
      .bind(capturedConfig.controller.toLowerCase()).first<{account_id:string}>())?.account_id,
    publicPosting:input.publicPosting,verdictPublisher:input.verdictPublisher,
    allowLocalSimulatedVerdictPublisher:input.allowLocalSimulatedVerdictPublisher,
    onRoutineReady:async media=>{
      await input.current?.();
      const projected=await projectReadyMediaRoutineSelection({
        db:input.db,config:capturedConfig,reads:input.reads,
        currentConfiguration:input.currentConfiguration ?? (async ()=>structuredClone(capturedConfig)),
        mediaId:media.id,
      });
      if (input.verdictPublisher?.ensureReference && projected.selected.reference) {
        await input.verdictPublisher.ensureReference({
          referenceId: projected.selected.reference.id,
          revision: projected.selected.reference.revision,
          epoch: projected.selected.reference.epoch,
          segmentLayoutSha256: projected.selected.reference.segmentLayoutSha256 as Hex,
          configurationRevision: capturedConfig.configurationRevision,
        });
      }
    },
    enqueue:input.enqueue,background:input.background,now:input.now});
}
