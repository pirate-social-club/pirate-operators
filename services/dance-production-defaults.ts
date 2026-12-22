import type { PublicClient } from "viem";
import { canonical, insist } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import type { DanceCanonicalSource } from "../packages/dance-chain/reader.ts";
import type { DancePorts } from "../packages/dance/contracts.ts";
import { DanceStore } from "../packages/dance/store.ts";
import { validateAuthority } from "../packages/dance/validation.ts";
import type { CommunityMediaPorts } from "./community-media-ports.ts";
import { CommunityPrivateDance, type PrivateMediaJob } from "./community-private-dance.ts";
import { createProductionDanceAuthority, type DanceAccountAuthorityFacts } from "./dance-production-authority.ts";
import {
  createProductionDancePorts, requireDanceProductionSelection,
  type DanceSelectedCatalogue,
} from "./dance-production.ts";
import { DanceSource3Bindings } from "./dance-source3-bindings.ts";
import { selectedCommunityMediaPosting } from "./community-media-posting.ts";
import type { PublicReadPorts } from "./community-public.ts";

export interface DanceVerifiedHostInputs {
  accounts(community: string, actor: string, learner: string): Promise<DanceAccountAuthorityFacts>;
  catalogue: DanceSelectedCatalogue;
  /** Exact canonical publication + measured audio, never a fixture/feed readiness flag.
   * A partial activated host may omit it only when the server-owned projection default is composed. */
  song?: CommunityMediaPorts["song"];
  songByPostId?: CommunityMediaPorts["songByPostId"];
}
/** In-process Root-owned service composition, NOT a JSON/browser/env permission
 * flag. Host v3 has finite source clearance; actual private authority,
 * catalogue/resource/lease/probe producers and Root runtime admission remain
 * required. Interface alignment is not real producer acceptance. */
export interface DanceProductionRuntimeInputs {
  selectionJson: string;
  selectionHash: string;
  reviewerConsent: DancePorts["reviewerConsent"];
  /** May be supplied by the server-owned projection-client join; never by a request. */
  client?: PublicClient;
  /** Ordinary verified public-post reader owned by application dependencies. */
  publicReads?: PublicReadPorts;
  renderer: Pick<Fetcher, "fetch">;
  /** Explicit host composition may be absent only when the server-owned protected
   * host producer is composed by application dependencies. */
  host?(input: {
    db: D1Database; source: DanceCanonicalSource; config: CommunityConfig;
    client: PublicClient;
  }): Promise<DanceVerifiedHostInputs>;
  /** Separately purposed signed public-video selection. Not a song/publication grant. */
  publicVideoPosting?: unknown;
  /** Must reconcile current admission/configuration, not return a cached boolean.
   * May be supplied by the server-owned activation/config join. */
  current?(config: CommunityConfig, source: DanceCanonicalSource): Promise<void>;
}

/** The SAME factory is called by default HTTP, queue and scheduled paths.
 * It only composes selected services. It does not send canonical commands,
 * choose providers, populate projections, apply DDL or activate public posts. */
export function createDanceProductionDefaults(input: {
  db: D1Database; bucket: R2Bucket;
  enqueue(job: PrivateMediaJob, options?: { delaySeconds: number }): Promise<void>;
  selected?: DanceProductionRuntimeInputs;
  /** Server-owned projection/config producers used only when the explicit input omits them. */
  client?: PublicClient;
  current?(config: CommunityConfig, source: DanceCanonicalSource): Promise<void>;
  /** Server-owned ordinary-publication song producer used only when the explicit host omits song. */
  song?(config: CommunityConfig, source: DanceCanonicalSource): CommunityMediaPorts["song"];
  songByPostId?(config: CommunityConfig, source: DanceCanonicalSource): NonNullable<CommunityMediaPorts["songByPostId"]>;
  /** Server-owned protected host producer used only when the explicit input omits host. */
  host?(input: {
    db: D1Database; source: DanceCanonicalSource; config: CommunityConfig;
    client: PublicClient;
  }): Promise<DanceVerifiedHostInputs>;
  /** Deployment safe-view freshness required before a signed selection can take effect. */
  maxSafeBlockAgeSeconds?: bigint;
  now?: () => number;
}) {
  input = { ...input };
  return async (config: CommunityConfig): Promise<CommunityPrivateDance> => {
    const admitted = input.selected;
    const hostProducer = admitted?.host ?? input.host;
    insist(admitted && typeof hostProducer === "function" && admitted.renderer &&
      (admitted.client || input.client) && (admitted.current || input.current),
      "dance_production_inputs_unavailable", 503);
    const selected = { ...admitted,
      client: admitted.client ?? input.client!,
      current: admitted.current ?? input.current!,
      reviewerConsent: structuredClone(admitted.reviewerConsent) };
    // Capture the config value so mutation during an async producer cannot
    // silently rebind this runtime to another release or community.
    const original = canonical(config), captured = structuredClone(config);
    const source = requireDanceProductionSelection({ ...selected, config: captured });
    const current = async () => {
      await selected.current(structuredClone(captured), structuredClone(source));
      insist(canonical(config) === original && canonical(captured) === original,
        "dance_production_configuration_changed", 503);
    };
    await current();
    const producedHost = await hostProducer({ db: input.db, source: structuredClone(source),
      config: structuredClone(captured), client: selected.client }),
      song = producedHost?.song ?? input.song?.(structuredClone(captured), structuredClone(source)),
      songByPostId = producedHost?.songByPostId ?? input.songByPostId?.(structuredClone(captured), structuredClone(source));
    insist(producedHost && typeof producedHost.accounts === "function" && producedHost.catalogue && typeof song === "function",
      "dance_production_host_unavailable", 503);
    const host = { ...producedHost, song, songByPostId };
    const authority = createProductionDanceAuthority({ ...input, source, config: captured,
      client: selected.client, accounts: host.accounts });
    const dance = createProductionDancePorts({ ...input, source, client: selected.client,
      catalogue: host.catalogue, authority: authority.authority,
      reviewerConsent: structuredClone(selected.reviewerConsent) });
    const source3 = new DanceSource3Bindings({ db: input.db,
      communityId: captured.communityId, sourceHash: source.sourceHash, dance });
    await current();
    insist(canonical(config) === original, "dance_production_configuration_changed", 503);
    return new CommunityPrivateDance({
      db: input.db, bucket: input.bucket, communityId: captured.communityId,
      renderer: selected.renderer, dance: { ...dance, async mediaBindingHash(binding) {
        binding = structuredClone(binding);
        await source3.assertSubmission(binding.mediaId, binding.captureHash, binding.recordingSha256);
        return dance.mediaBindingHash(binding);
      } }, catalogue: host.catalogue, source3, current,
      async active(actor) {
        await current();
        const facts = await dance.authority(captured.communityId, actor.accountId, actor.accountId);
        validateAuthority(facts, actor.accountId, actor.accountId);
        if (!facts.actor.active) return false;
        await new DanceStore(input.db).assert([facts.fence]);
        return true;
      },
      async song(key, revision) {
        await current();
        const resolved = structuredClone(await host.song(key, revision));
        insist(resolved.communityId === captured.communityId && resolved.songKey === key &&
          resolved.songRevision === revision, "dance_source3_song_changed", 409);
        return resolved;
      },
      songByPostId: host.songByPostId ? async (postId) => {
        await current();
        const resolved = structuredClone(await host.songByPostId!(postId));
        insist(resolved.communityId === captured.communityId && resolved.postId === postId,
          "dance_source3_song_changed", 409);
        return resolved;
      } : undefined,
      reservation: (actor, intent, s) => source3.reservation(actor, intent, s),
      preview: (actor, media) => source3.preview(actor, media),
      publicPosting: selected.publicVideoPosting === undefined ? undefined : selectedCommunityMediaPosting({
        db: input.db, config: captured, decision: selected.publicVideoPosting,
        verification: input.maxSafeBlockAgeSeconds === undefined ? undefined : {
          client: selected.client,
          currentConfiguration: async () => { await current(); return structuredClone(captured); },
          now: () => Math.floor((input.now ? input.now() : Date.now()) / 1000),
          maxSafeBlockAgeSeconds: input.maxSafeBlockAgeSeconds,
        },
      }),
      enqueue: input.enqueue, now: input.now,
    });
  };
}
