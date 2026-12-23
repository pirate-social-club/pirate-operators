import { forPlanning, type OwnerVerification } from "../community/owner-authorization-verifier.ts";
import {
  canonicalPath, communityPinSourcePath,
  signCanonicalRequest,
  readCanonicalBytes,
  verifyCanonicalResponse,
  canonicalAuthority,
  type CanonicalAction,
} from "./canonical-protocol.ts";
import { sha256 } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import {
  logRecognitionHostTimeout,
  markHostTimeout,
  withUpstreamStatus,
} from "./failure-diagnostics.ts";
import {
  bytes32,
  canonical,
  CommunityError,
  exact,
  hashJson,
  insist,
  object,
  text,
} from "../community/common.ts";
import type { CommunityConfig } from "../community/config-manifest.ts";
import { address } from "../community/manifest-core.ts";
import { validateLyrics } from "../community/lyric-manifest.ts";
import { requireOwnerIdentity } from "../community/owner-authorization.ts";
import { recognitionRequestTypes } from "./authorization.ts";
import type { ReleaseContext } from "../release/authority.ts";
import { acceptedIntent, reservationId } from "./intent.ts";
import { recognitionWindow } from "./canonical-intent.ts";
import {
  verifyReservation,
  type ReservationReceipt,
} from "./reservation-receipt.ts";
import {
  canonicalPostingBinding,
  canonicalPostingInput,
  independentCanonicalPublication,
  requireFirstSongRevision,
  type CanonicalChainInputs,
} from "./canonical-chain.ts";
import type {
  CanonicalAttemptObserver,
  CanonicalCommunity,
  CanonicalSnapshot,
  CanonicalSource,
} from "./canonical-community.ts";
import type { AcceptedIntent } from "./intent.ts";
import { requireSameCanonicalSource } from "./canonical-community.ts";

async function snapshot(
  input: unknown,
  config: CommunityConfig,
  verification?: OwnerVerification,
): Promise<CanonicalSnapshot> {
  const v = object(input);
  exact(v, [
    "intent",
    "config",
    "context",
    "title",
    "lyrics",
    "ownerAuthorization",
  ]);
  const intent = acceptedIntent(v.intent),
    c = object(v.context);
  requireFirstSongRevision(intent.publicationRevision);
  const owner = await requireOwnerIdentity(
    v.ownerAuthorization,
    config,
    intent.creatorKey.slice("eip155:6343:".length),
    verification,
  );
  insist(Math.floor(intent.acceptedAt/1000)>=owner.validFrom&&Math.floor(intent.acceptedAt/1000)<owner.expiresAt,"recognition_original_owner_window_changed",403);
  insist(
    hashJson(owner) === intent.ownerAuthorizationSha256,
    "recognition_owner_authority_changed",
    403,
  );
  exact(c, [
    "jobId",
    "admissionId",
    "postId",
    "authorId",
    "recipient",
    "lineage",
    "lyrics",
    "rating",
  ]);
  insist(
    c.lineage === "root" && (c.rating === "general" || c.rating === "adult"),
    "canonical_release_context_changed",
    409,
  );
  const context: ReleaseContext = {
    jobId: text(c.jobId, 128),
    admissionId: bytes32(c.admissionId),
    postId: bytes32(c.postId),
    authorId: bytes32(c.authorId),
    recipient: address(c.recipient),
    lineage: "root" as const,
    lyrics: validateLyrics(c.lyrics),
    rating: c.rating,
  };
  insist(
    canonical(v.config) === canonical(config) &&
      intent.communityId === config.communityId &&
      intent.configurationRevision === config.configurationRevision &&
      intent.communityOrigin === config.app.origin &&
      intent.namespace === config.policies.recognition?.namespace &&
      intent.profileSha256 === config.policies.recognition?.sha256 &&
      context.jobId === intent.jobId &&
      context.postId === intent.postId &&
      context.lyrics.communityId === intent.communityId &&
      context.lyrics.postId === intent.postId &&
      context.lyrics.postsContract === config.postsContract &&
      context.lyrics.sourceText === v.lyrics,
    "canonical_snapshot_changed",
    409,
  );
  return {
    intent,
    config,
    context,
    title: text(v.title, 200),
    lyrics: text(v.lyrics, 256 * 1024),
    ownerAuthorization: v.ownerAuthorization,
    ownerWindow: { validFrom: owner.validFrom, expiresAt: owner.expiresAt },
  };
}
/** Most questions are answered within a few seconds. One that hangs is dropped
 * and asked once more, with a new signature and the long limit, so a community
 * that is slow rather than silent still gets through. `ready` waits for further
 * services and `audio` carries a whole file: one try with the long limit. */
const QUESTION_LIMIT_MS = 10_000;
const LONG_QUESTION_LIMIT_MS = 30_000;
const LONG_QUESTIONS: ReadonlySet<CanonicalAction> = new Set(["ready", "audio"]);
export interface CanonicalClientInputs {
  source?: "community-pinner";
  signer: Pick<PrivateKeyAccount, "address" | "signTypedData">;
  chain: CanonicalChainInputs;
  /** Independently selected registry/chain reader, never learned from a response. */
  currentConfiguration(): Promise<CommunityConfig>;
  /** The same read for a first look, at most seconds old. */
  planningConfiguration?(): Promise<CommunityConfig>;
  transport?: (request: Request) => Promise<Response>;
}
export function canonicalCommunityClient(
  inputs: CanonicalClientInputs,
): CanonicalCommunity & {
  ready(
    intent: import("./intent.ts").AcceptedIntent,
  ): Promise<ReservationReceipt>;
} {
  const buildClient = (options?: {
    openingConfig?: CommunityConfig;
    observer?: CanonicalAttemptObserver;
    sourceCache?: Map<string, AcceptedIntent>;
    /** Only an attempt opened with "plan" may use a remembered answer at all. */
    planned?: boolean;
  }): CanonicalCommunity & {
    ready(
      intent: import("./intent.ts").AcceptedIntent,
    ): Promise<ReservationReceipt>;
  } => {
    const openingConfig = options?.openingConfig;
    const observer = options?.observer;
    const sourceCache = options?.sourceCache;
    const readFreshConfig = async () => {
      const started = Date.now();
      try {
        return await inputs.currentConfiguration();
      } finally {
        observer?.onConfigurationRead?.(Date.now() - started, true);
      }
    };
    const currentConfig = openingConfig
      ? async () => openingConfig
      : readFreshConfig;
    const { planning, ...live } = inputs.chain.ownerVerification ?? {};
    const ownerVerification: OwnerVerification | undefined =
      inputs.chain.ownerVerification
        ? {
            ...(live as OwnerVerification),
            currentConfiguration: currentConfig,
            ...(options?.planned && planning
              ? { planning: { ...planning, currentConfiguration: currentConfig } }
              : {}),
          }
        : undefined;
    const attemptChain: CanonicalChainInputs = ownerVerification
      ? { ...inputs.chain, ownerVerification }
      : inputs.chain;
    const call = async (
      action: CanonicalAction,
      body: Record<string, unknown>,
      signal?: AbortSignal,
    ) => {
      const config = await currentConfig(),
        once = LONG_QUESTIONS.has(action);
      let answer: Awaited<ReturnType<typeof ask>> | undefined;
      for (let attempt = 1; !answer; attempt++) {
        const limitMs = once || attempt > 1 ? LONG_QUESTION_LIMIT_MS : QUESTION_LIMIT_MS,
          limit = AbortSignal.timeout(limitMs), started = Date.now();
        try {
          answer = await ask(config, action, body, AbortSignal.any([limit, ...(signal ? [signal] : [])]));
        } catch (error) {
          // Only silence is repeated. Any answer, a refusal included, stands,
          // and so does a caller that has stopped waiting.
          if (!limit.aborted || signal?.aborted || error instanceof CommunityError) throw error;
          const repeated = !once && attempt === 1;
          logRecognitionHostTimeout({ event: "recognition_host_timeout",
            action, attempt, repeated, waitedMs: Date.now() - started, limitMs });
          if (!repeated) throw markHostTimeout(error);
        }
      }
      if (!openingConfig) {
        insist(
          canonical(await readFreshConfig()) === canonical(config),
          "canonical_authority_changed",
          403,
        );
      }
      signal?.throwIfAborted();
      return answer;
    };
    /** One signed question and its complete, verified answer within `deadline`. */
    const ask = async (
      config: CommunityConfig,
      action: CanonicalAction,
      body: Record<string, unknown>,
      deadline: AbortSignal,
    ) => {
      const wire = await signCanonicalRequest(inputs.signer, config, action, body);
      const hostStarted = Date.now();
      let response: Response;
      let bytes: Uint8Array<ArrayBuffer>;
      try {
        response = await (inputs.transport ?? fetch)(
          new Request(config.app.origin + (inputs.source ? communityPinSourcePath : canonicalPath), {
            method: "POST",
            redirect: "manual",
            signal: deadline,
            headers: { "content-type": "application/json" },
            body: canonical(wire),
          }),
        );
        if (!response.ok) {
          // Not awaited: a cancellation that never settles must not hold the error.
          response.body?.cancel().catch(() => {});
          throw withUpstreamStatus(
            new CommunityError("canonical_community_unavailable", 503),
            response.status,
          );
        }
        insist(
          response.headers.get("content-type") ===
            (action === "audio" ? "application/octet-stream" : "application/json"),
          "canonical_response_invalid",
          503,
        );
        bytes = await readCanonicalBytes(
          response,
          action === "audio" ? 25 * 1024 * 1024 : 1024 * 1024,
          deadline,
        );
      } finally {
        observer?.onHostCall?.(action, Date.now() - hostStarted);
      }
      await verifyCanonicalResponse(
        JSON.parse(response.headers.get("x-pirate-canonical-receipt") ?? "null"),
        wire,
        config,
        bytes,
      );
      deadline.throwIfAborted();
      return {
        config,
        wire,
        data:
          action === "audio"
            ? bytes
            : JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
      };
    };
    const sourceBody = (p: CanonicalSource) => {
      requireFirstSongRevision(p.publicationRevision);
      return { source: p };
    };
    return {
      currentConfiguration: currentConfig,
      async beginAttempt(nextObserver, purpose) {
        const started = Date.now();
        let opening: CommunityConfig;
        try {
          opening = purpose === "plan" && inputs.planningConfiguration
            ? await inputs.planningConfiguration()
            : await inputs.currentConfiguration();
        } finally {
          nextObserver?.onConfigurationRead?.(Date.now() - started, true);
        }
        const community = buildClient({
          openingConfig: opening,
          observer: nextObserver,
          sourceCache: new Map(),
          planned: purpose === "plan",
        });
        return {
          config: opening,
          community,
          openedLive: purpose !== "plan" ||
            !(inputs.planningConfiguration || inputs.chain.ownerVerification?.planning),
          async verifyFreshAuthority() {
            const recheckStarted = Date.now();
            let fresh: CommunityConfig;
            try {
              fresh = await inputs.currentConfiguration();
            } finally {
              nextObserver?.onConfigurationRead?.(
                Date.now() - recheckStarted,
                true,
              );
            }
            insist(
              canonical(fresh) === canonical(opening),
              "canonical_authority_changed",
              403,
            );
            return fresh;
          },
        };
      },
      async read(jobId, purpose) {
        const r = await call("read", { jobId }),
          value = await snapshot(r.data, r.config,
            purpose === "plan" ? forPlanning(ownerVerification) : ownerVerification);
        insist(value.intent.jobId === jobId, "canonical_snapshot_changed", 409);
        return value;
      },
      async source(p) {
        const key = sourceCache ? canonical(p) : undefined;
        if (key && sourceCache!.has(key)) return sourceCache!.get(key)!;
        const response = await call("source", sourceBody(p)),
          value = await snapshot(response.data, response.config, ownerVerification);
        const accepted = requireSameCanonicalSource(value.intent, p);
        if (key) sourceCache!.set(key, accepted);
        return accepted;
      },
      async posting(p, claimed) {
        requireFirstSongRevision(p.publicationRevision);
        const response = await call("posting", { intent: p, posting: claimed }),
          value = canonicalPostingBinding(response.data);
        insist(
          canonical(value) === canonical(claimed),
          "canonical_posting_invalid",
          409,
        );
        await canonicalPostingInput(p, value, response.config);
        return value;
      },
      async publication(p, claimed) {
        requireFirstSongRevision(p.publicationRevision);
        const response = await call("publication", {
            intent: p,
            posting: claimed,
          }),
          witness = await independentCanonicalPublication(
            response.data,
            response.config,
            attemptChain,
          );
        insist(
          canonical(witness.intent) === canonical(p) &&
            canonical(witness.posting) === canonical(claimed),
          "recognition_intent_changed",
          409,
        );
        if (!openingConfig) {
          insist(
            canonical(await readFreshConfig()) ===
              canonical(response.config),
            "canonical_authority_changed",
            403,
          );
        }
        return witness.publication;
      },
      async findPublication(postId, revision) {
        requireFirstSongRevision(revision);
        const r = await call("find_publication", { postId, revision });
        if (r.data === null) return null;
        const value = (
          await independentCanonicalPublication(r.data, r.config, attemptChain)
        ).publication;
        insist(
          value.communityId === r.config.communityId &&
            value.postId === postId &&
            value.publicationRevision === revision,
          "canonical_publication_changed",
          409,
        );
        if (!openingConfig) {
          insist(
            canonical(await readFreshConfig()) === canonical(r.config),
            "canonical_authority_changed",
            403,
          );
        }
        return value;
      },
      async audio(p, signal) {
        const bytes = (await call("audio", sourceBody(p), signal))
          .data as Uint8Array<ArrayBuffer>;
        insist(
          bytes.byteLength === p.audioBytes && sha256(bytes) === p.audioSha256,
          "recognition_audio_changed",
          409,
        );
        return bytes;
      },
      async authorize(p, operationId) {
        const response = await call("authorize", { ...sourceBody(p), operationId }),
          data = object(response.data);
        exact(data, ["authorized", "validFrom", "expiresAt"]);
        insist(data.authorized === true, "canonical_response_invalid", 503);
        return recognitionWindow(data);
      },
      async ready(p) {
        requireFirstSongRevision(p.publicationRevision);
        const response = await call("ready", { intent: p }),
          data = object(response.data);
        exact(data, ["request", "receipt"]);
        const request = object(data.request),
          a = object(request.authorization),
          body = object(request.body),
          profile = canonicalAuthority(response.config);
        exact(request, ["authorization", "body", "signature"]);
        exact(body, ["jobId"]);
        exact(
          a,
          recognitionRequestTypes.RecognitionRequest.map((f) => f.name),
        );
        insist(
          a.action === "intent_status" &&
            a.nonce === response.wire.payload.nonce &&
            a.namespace === profile.namespace &&
            a.profileSha256 === profile.sha256 &&
            a.communityId === p.communityId &&
            a.communityOrigin === p.communityOrigin &&
            a.serviceOrigin === profile.origin &&
            a.configurationRevision === p.configurationRevision &&
            a.publisher === response.config.publisher &&
            a.bodySha256 === hashJson(body) &&
            body.jobId === p.jobId,
          "recognition_reservation_scope_mismatch",
          403,
        );
        const r = await verifyReservation(
          data.receipt,
          profile,
          {
            purpose: "accepted_intent",
            namespace: profile.namespace,
            profileSha256: profile.sha256,
            communityId: p.communityId,
            configurationRevision: p.configurationRevision,
            intentSha256: hashJson(p),
            reservationId: reservationId(p),
            requestSha256: hashJson(request),
          },
          inputs.chain.ownerVerification?.now() ?? Math.floor(Date.now() / 1000),
        );
        insist(
          r.intentSha256 === hashJson(p) &&
            r.reservationId === reservationId(p) &&
            r.communityId === p.communityId &&
            r.configurationRevision === p.configurationRevision &&
            r.profileSha256 === p.profileSha256 &&
            r.namespace === p.namespace &&
            ["ready", "committing", "committed"].includes(r.state) &&
            r.recordingState === "ready" &&
            r.recordingId &&
            r.expiresAt > Math.floor(Date.now() / 1000),
          "catalog_pending",
          503,
        );
        if (!openingConfig) {
          insist(
            canonical(await readFreshConfig()) ===
              canonical(response.config),
            "canonical_authority_changed",
            403,
          );
        }
        return r;
      },
    };
  };
  return buildClient();
}
