import { sha256 } from "viem";
import { canonical, hashJson, insist } from "../community/common.ts";
import type { CommunityConfig } from "../community/config-manifest.ts";
import type { ReleaseContext } from "../release/authority.ts";
import {
  canonicalPosting,
  canonicalPublication,
  readCanonicalIntent,
  recognitionWindow,
  type CanonicalIntentPorts,
  type RecognitionWindow,
} from "./canonical-intent.ts";
import type { AcceptedIntent, PostingBinding } from "./intent.ts";
import type { VerifiedPublication } from "./model.ts";

export interface CanonicalSnapshot {
  intent: AcceptedIntent;
  config: CommunityConfig;
  context: ReleaseContext;
  title: string;
  lyrics: string;
  ownerAuthorization: unknown;
  /** Window of the verified owner authorization bound to intent.ownerAuthorizationSha256. */
  ownerWindow: RecognitionWindow;
}
export type CanonicalSource = AcceptedIntent | VerifiedPublication;
export function requireSameCanonicalSource(
  current: AcceptedIntent,
  p: CanonicalSource,
) {
  insist(
    current.communityId === p.communityId &&
      current.namespace === p.namespace &&
      current.postId === p.postId &&
      current.publicationRevision === p.publicationRevision &&
      current.configurationRevision === p.configurationRevision &&
      current.audioSha256 === p.audioSha256 &&
      current.audioBytes === p.audioBytes &&
      current.audioObjectKey === p.audioObjectKey &&
      current.creatorKey === p.creatorKey &&
      current.audioRevision === p.audioRevision &&
      current.termsRevision === p.termsRevision &&
      current.termsSha256 === p.termsSha256 &&
      current.allowsDerivatives === p.allowsDerivatives,
    "recognition_private_source_changed",
    403,
  );
  if ("schema" in p)
    insist(
      canonical(current) === canonical(p),
      "recognition_intent_changed",
      403,
    );
  return current;
}
/** "plan" is for a first look that a live one always follows before anything is
 * sent, charged, decided or answered. It may rest on a safe block a few seconds
 * old. Only two harmless rows can come before the live look: a request's nonce,
 * which expires, and a receipt the provider had already given. A refusal found
 * outside the shared view is not asked again: it can be a few seconds old, and
 * always says no. */
export type CanonicalPurpose = "plan";
export interface CanonicalAttemptObserver {
  onConfigurationRead?(durationMs: number, fresh: boolean): void;
  onHostCall?(action: string, durationMs: number): void;
}
export interface CanonicalAttempt {
  readonly config: CommunityConfig;
  readonly community: CanonicalCommunity;
  /** Whether the opening and every look of this attempt were live. */
  readonly openedLive: boolean;
  /** Runs the complete uncached currentConfiguration() path and verifies that
   * the freshly authenticated authority still matches this attempt's opening
   * configuration. */
  verifyFreshAuthority(): Promise<CommunityConfig>;
}
/** Explicit community operations. No SQL, bucket handles, paths or signing
 * callbacks cross this boundary. The private registry selects each community. */
export interface CanonicalCommunity {
  currentConfiguration(): Promise<CommunityConfig>;
  /** Start an attempt-scoped view that reuses one opening configuration read
   * across intermediate host/signature checks and exposes verifyFreshAuthority()
   * for the required uncached pre-send recheck. */
  beginAttempt?(observer?: CanonicalAttemptObserver, purpose?: CanonicalPurpose): Promise<CanonicalAttempt>;
  read(jobId: string, purpose?: CanonicalPurpose): Promise<CanonicalSnapshot>;
  source(publication: CanonicalSource): Promise<AcceptedIntent>;
  posting(intent: AcceptedIntent, claimed: unknown): Promise<PostingBinding>;
  publication(
    intent: AcceptedIntent,
    posting: PostingBinding,
  ): Promise<VerifiedPublication>;
  findPublication(
    postId: string,
    revision: number,
  ): Promise<VerifiedPublication | null>;
  audio(
    publication: CanonicalSource,
    signal?: AbortSignal,
  ): Promise<Uint8Array<ArrayBuffer>>;
  authorize(
    source: CanonicalSource,
    operationId: string,
  ): Promise<RecognitionWindow>;
}
export function localCanonicalCommunity(
  ports: CanonicalIntentPorts,
): CanonicalCommunity {
  const build = (
    readConfiguration: () => Promise<CommunityConfig>,
    observer?: CanonicalAttemptObserver,
    sourceCache?: Map<string, AcceptedIntent>,
  ): CanonicalCommunity => {
    const wrappedPorts: CanonicalIntentPorts = Object.create(ports, {
      currentConfiguration: { value: readConfiguration, enumerable: true },
    });
    const read = async (jobId: string): Promise<CanonicalSnapshot> => {
      const started = Date.now();
      try {
        const { intent, config, input, owner } = await readCanonicalIntent(
          wrappedPorts,
          jobId,
        );
        return {
          intent,
          config,
          context: input.context,
          title: input.metadata.title,
          lyrics: input.metadata.lyrics.sourceText,
          ownerAuthorization: await ports.ownerAuthorization(),
          ownerWindow: { validFrom: owner.validFrom, expiresAt: owner.expiresAt },
        };
      } finally {
        observer?.onHostCall?.("read", Date.now() - started);
      }
    };
    const source = async (p: CanonicalSource) => {
      const key = sourceCache ? canonical(p) : undefined;
      if (key && sourceCache!.has(key)) return sourceCache!.get(key)!;
      const started = Date.now();
      let accepted: AcceptedIntent;
      try {
        let jobId: string;
        if ("schema" in p) jobId = p.jobId;
        else {
          const row = await ports.db
            .withSession("first-primary")
            .prepare(
              `SELECT j.job_id FROM publication_jobs j
        JOIN media_submissions s ON s.submission_id=j.submission_id WHERE s.post_id=?`,
            )
            .bind(p.postId)
            .first<{ job_id: string }>();
          insist(row, "recognition_publication_unverified", 403);
          jobId = row.job_id;
        }
        const current = (await readCanonicalIntent(wrappedPorts, jobId)).intent;
        accepted = requireSameCanonicalSource(current, p);
      } finally {
        observer?.onHostCall?.("source", Date.now() - started);
      }
      if (key) sourceCache!.set(key, accepted);
      return accepted;
    };
    const api: CanonicalCommunity = {
      currentConfiguration: readConfiguration,
      async beginAttempt(nextObserver) {
        const started = Date.now();
        let opening: CommunityConfig;
        try {
          opening = await ports.currentConfiguration();
        } finally {
          nextObserver?.onConfigurationRead?.(Date.now() - started, true);
        }
        const attemptCommunity = build(
          async () => opening,
          nextObserver,
          new Map(),
        );
        return {
          config: opening,
          community: attemptCommunity,
          openedLive: true,
          async verifyFreshAuthority() {
            const recheckStarted = Date.now();
            let fresh: CommunityConfig;
            try {
              fresh = await ports.currentConfiguration();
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
      read,
      source,
      posting: (p, posting) => canonicalPosting(wrappedPorts, p, posting),
      publication: (p, posting) => canonicalPublication(wrappedPorts, p, posting),
      async findPublication(postId, revision) {
        const row = await ports.db
          .withSession("first-primary")
          .prepare(
            `SELECT o.intent_json,o.posting_json
        FROM publication_catalog_obligations o JOIN media_submissions s ON s.submission_id=json_extract(o.intent_json,'$.submissionId')
        WHERE s.post_id=? AND json_extract(o.intent_json,'$.publicationRevision')=?`,
          )
          .bind(postId, revision)
          .first<{ intent_json: string; posting_json: string | null }>();
        return row?.posting_json
          ? canonicalPublication(
              wrappedPorts,
              JSON.parse(row.intent_json),
              JSON.parse(row.posting_json),
            )
          : null;
      },
      async audio(p, signal = new AbortController().signal) {
        const started = Date.now();
        try {
          const current = await source(p);
          signal.throwIfAborted();
          const object = await ports.media.get(current.audioObjectKey);
          insist(object, "recognition_private_media_missing", 503);
          const bytes = new Uint8Array(await object.arrayBuffer());
          signal.throwIfAborted();
          insist(
            bytes.byteLength === current.audioBytes &&
              sha256(bytes) === current.audioSha256,
            "recognition_audio_changed",
            409,
          );
          await source(p);
          signal.throwIfAborted();
          return bytes;
        } finally {
          observer?.onHostCall?.("audio", Date.now() - started);
        }
      },
      async authorize(p, id) {
        const started = Date.now();
        try {
          await source(p);
          const window = recognitionWindow(
            await ports.authorizeRecognition(id, hashJson(p)),
          );
          await source(p);
          return window;
        } finally {
          observer?.onHostCall?.("authorize", Date.now() - started);
        }
      },
    };
    return api;
  };
  return build(() => ports.currentConfiguration());
}
export function canonicalCommunity(
  input: CanonicalIntentPorts | CanonicalCommunity,
): CanonicalCommunity {
  return "db" in input ? localCanonicalCommunity(input) : input;
}
