import { canonical, CommunityError } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { logUnnamedError } from "../packages/community/unnamed-error-log.ts";
import { VIDEO_CONSENT, type MediaRecord } from "../packages/community-media/contracts.ts";
import { MediaRepository } from "../packages/community-media/repository.ts";
import { MediaError, terminal } from "../packages/community-media/validation.ts";
import {
  createPublicPageLook,
  type CommunityMedia,
  type ProvedClip,
  type PublicClipReuse,
} from "./community-media.ts";
import { atMost, CLIPS_AT_A_TIME } from "./at-most.ts";
import { activeCommunityAccount, activeCommunityAccounts } from "./dance-private-catalogue.ts";
import type { PublicReadPorts } from "./community-public.ts";
import { reported, watched } from "./public-chain-watch.ts";
import {
  isSongRefused,
  localSongs,
  retireCommunity,
  retireOtherConfigurations,
  settledSongs,
  songRefusalSeq,
} from "./public-result-local.ts";
import { OPENED_AGE_MS, type PublicCheck, type PublicResultStore } from "./public-result-store.ts";

/** A visitor's refresh leaves out a clip proved less than this long ago. */
const YOUNG_MS = 45_000;
/** The scheduler leaves out only what was proved just now: whatever it passes
 * over must last until its next tick, a minute later, has ended. */
const YOUNG_FOR_TICK_MS = 5_000;

interface Proof extends ProvedClip {
  readonly config: CommunityConfig;
  /** The clip's own row and the song rows it was proved with. */
  readonly record: string;
  readonly songs: string;
  /** From a saved state the chain says is unchanged, not from a check here. */
  readonly opened?: true;
}
type Refused = Omit<Proof, "title" | "published">;
interface Page {
  readonly config: CommunityConfig;
  /** No clip was left out of its check as young enough. */
  readonly whole: boolean;
}
/** The part of the installed Dance runtime a public clip needs. */
interface ClipRuntime {
  readonly media: CommunityMedia;
  readonly current?: () => Promise<void>;
}
export interface PublicClipInput {
  store: PublicResultStore;
  db: D1Database;
  communityId: string;
  configuration: () => Promise<CommunityConfig>;
  reads: PublicReadPorts;
  /** The runtime opened with a configuration this request has just read. */
  runtime: (config: CommunityConfig) => Promise<ClipRuntime>;
  background: (refresh: Promise<unknown>) => void;
  /** The scheduler asks, and proves the page again before it is needed. */
  renew?: boolean;
}
/** Proved clips, and the configuration they were proved under. */
export interface ReusedClips {
  readonly config: CommunityConfig;
  readonly reuse: PublicClipReuse;
  readonly stale?: true;
}

const keys = (communityId: string) => ({
  clip: (id: string) => `playback:${communityId}:${id}`,
  refused: (id: string) => `refused:${communityId}:${id}`,
  // An author's page has places of its own, or readers of profiles could keep
  // everyone's page from being checked.
  page: (limit: number, author?: string) =>
    author ? `authorclips:${communityId}:${author}:${limit}` : `clips:${communityId}:${limit}`,
});
const firstRows = (repository: MediaRepository, limit: number, author?: string) =>
  author ? repository.authorFeed(author, limit) : repository.feed(limit);
/** The clip's row without the note that its local copy is deleted. The note says
 * nothing about the video, so what was proved or saved before it still fits. */
export function withoutTrimNote({ renditionTrimmed: _, ...record }: MediaRecord) {
  return record;
}
const same = (known: Refused | undefined, record: MediaRecord, songs: string) =>
  known !== undefined && known.songs === songs && known.record === canonical(withoutTrimNote(record));

/** Of these rows, the ones the chain has proved exactly as they are now, with
 * the proofs that may still be served. */
export function heldClips(
  store: PublicResultStore,
  communityId: string,
  rows: readonly MediaRecord[],
  songs: string,
) {
  const key = keys(communityId);
  return rows.flatMap((record) => {
    const proof = store.peek<Proof>(key.clip(record.id));
    return proof && same(proof, record, songs) ? [{ record, proof }] : [];
  });
}

/** Ids of rows this process judged and refused on this exact database state. */
export function heldRefusedClipIds(store: PublicResultStore, communityId: string, rows: readonly MediaRecord[], songs: string) {
  const key = keys(communityId);
  return new Set(rows.filter((r) => { const f = store.peek<Refused>(key.refused(r.id)); return f && !f.opened && same(f, r, songs); }).map((r) => r.id));
}

/** Fills the first page from a saved state, as of `at`. A listed clip without a
 * proof is left out of it until the full check behind it has ended. */
export function openClips(
  store: PublicResultStore,
  config: CommunityConfig,
  songs: string,
  limit: number,
  clips: readonly {
    readonly record: MediaRecord;
    readonly proof?: ProvedClip;
    readonly provedAt?: number;
    readonly refused?: true;
  }[],
  at: number,
  provedAt?: number,
  outageOpened = false,
) {
  if (outageOpened && (!Number.isSafeInteger(provedAt) || provedAt! <= 0)) return;
  const key = keys(config.communityId),
    verifiedAt = outageOpened ? provedAt! : at - OPENED_AGE_MS,
    complete = clips.some(({ proof }) => proof) && clips.every(({ proof, refused }) => proof || refused);
  for (const { record, proof, provedAt: clipProvedAt, refused } of clips) {
    const known: Refused = { config, record: canonical(withoutTrimNote(record)), songs, opened: true };
    if (proof) {
      const clipStamp =
        Number.isSafeInteger(clipProvedAt) && clipProvedAt! > 0 ? clipProvedAt! : provedAt;
      store.putOpened(
        key.clip(record.id),
        { ...known, ...proof },
        outageOpened ? clipStamp! : verifiedAt,
        clipStamp,
        outageOpened,
      );
    } else if (complete && refused && !store.peek(key.clip(record.id)))
      store.putOpened(key.refused(record.id), known, verifiedAt, provedAt, outageOpened);
  }
  const page: Page = { config, whole: false };
  // An empty or incomplete page needs a real check.
  if (complete) store.putOpened(key.page(limit), page, verifiedAt, provedAt, outageOpened);
}

/** Whether the chain has refused this clip and not proved it again since. */
export const clipRefused = (store: PublicResultStore, communityId: string, id: string) =>
  store.refused(keys(communityId).clip(id));

export const hasClips = async ({ db, communityId }: PublicClipInput, author: string) =>
  /^0x[0-9a-f]{64}$/.test(author) &&
  (await new MediaRepository(db, communityId).authorFeed(author, 1)).length > 0;

/** The first page of the public clip feed, or of one author's clips. Which clips it lists is read from
 * the community's database on every call; the store only says which of them the
 * chain has proved, each up to 90 s after its own proof. */
export async function publicClipFeed(
  input: PublicClipInput,
  limit: number,
  author?: string,
): Promise<ReusedClips> {
  const { store, db, communityId } = input,
    key = keys(communityId),
    pageKey = key.page(limit, author);
  /** Every listed clip needs an answer for exactly the rows there are now. */
  const covered = async () => {
    const rows = await firstRows(new MediaRepository(db, communityId), limit, author),
      songs = await localSongs(db, communityId);
    return rows.every(
      (row) =>
        (row.publicSong !== undefined && isSongRefused(store, communityId, row.publicSong.postId)) ||
        same(store.peekOutage<Proof>(key.clip(row.id))?.value, row, songs) ||
        same(store.peekOutage<Refused>(key.refused(row.id))?.value, row, songs),
    );
  };
  if (store.peekOutage<Page>(pageKey) && !(await covered())) store.drop(pageKey);
  // What this request proved itself, in case it may not be kept. A clip it left
  // out as young enough is not in here: that one ends with its own age limit.
  const own = new Map<string, Proof>(),
    prove = (check: PublicCheck) => provePage(input, limit, check, own, author);
  let stale = false;
  const page = await (input.renew
    ? store.renew<Page>(pageKey, prove, async (page) => page.whole && (await covered()))
    : store.read<Page>(pageKey, prove, input.background, {
        outage: true,
        onStale: () => { stale = true; },
      })
  ).catch((error: unknown) => {
    throw reported(error);
  });
  const songs = await localSongs(db, communityId);
  return {
    config: page.config,
    ...(stale ? { stale: true as const } : {}),
    reuse: {
      activeAuthors: (accountIds) => activeCommunityAccounts(db, accountIds),
      proof: async (record) => {
        if (record.publicSong && isSongRefused(store, communityId, record.publicSong.postId))
          return undefined;
        return [store.peekOutage<Proof>(key.clip(record.id))?.value, own.get(record.id)].find((known) =>
          same(known, record, songs),
        );
      },
    },
  };
}

interface Answer {
  readonly record: MediaRecord;
  /** Proved a short while ago, and still the same clip: left as it is. */
  readonly young?: true;
  readonly clip?: ProvedClip;
  /** False when the chain could not be asked. */
  readonly refused?: boolean;
}
async function provePage(
  input: PublicClipInput,
  limit: number,
  check: PublicCheck,
  own: Map<string, Proof>,
  author?: string,
): Promise<Page> {
  const { store, db, communityId } = input,
    key = keys(communityId),
    young = input.renew ? YOUNG_FOR_TICK_MS : YOUNG_MS,
    startedSeq = songRefusalSeq(store, communityId);
  return proveUnder(input, check, async (config, media) => {
    const {
      value: answers,
      songs,
      settled,
    } = await settledSongs(db, communityId, async () => {
      const records = await firstRows(media.ports.repository, limit, author),
        songs = await localSongs(db, communityId),
        page = createPublicPageLook(
          records.filter((record) => {
            const known = store.peek<Proof>(key.clip(record.id), young);
            return !(known && same(known, record, songs) && canonical(known.config) === canonical(config));
          }),
        );
      return atMost(CLIPS_AT_A_TIME, records, async (record): Promise<Answer> => {
        // It keeps its own age: this page does not make it any younger.
        const known = store.peek<Proof>(key.clip(record.id), young);
        if (known && same(known, record, songs) && canonical(known.config) === canonical(config))
          return { record, young: true };
        try {
          return await watched(() => media.provePublicClip(record.id, page));
        } catch (error) {
          return { record, refused: !store.unreachable(error) };
        }
      });
    });
    return () => {
      // A clip that could not be asked about keeps the answer it has, no longer
      // than that one lasts, and this page is not kept without it.
      if (!settled || answers.some((answer) => answer.refused === false)) check.incomplete();
      for (const { record, clip, refused } of answers) {
        const known: Refused = { config, record: canonical(withoutTrimNote(record)), songs };
        const songRefused =
          record.publicSong !== undefined &&
          isSongRefused(store, communityId, record.publicSong.postId, startedSeq);
        if (clip && !songRefused) {
          own.set(record.id, { ...known, ...clip });
          if (settled) store.put(key.clip(record.id), { ...known, ...clip }, check.startedAt);
        } else if (refused || songRefused) {
          store.refuse(key.clip(record.id), check.startedAt);
          if (settled) store.put(key.refused(record.id), known, check.startedAt);
        }
      }
      return { config, whole: !answers.some((answer) => answer.young) };
    };
  });
}

/** One public clip for playback, or undefined for every other kind of media,
 * which never reads or fills the store. What the community's own database does
 * not know or refuses is answered here, before the clip takes a place. */
export async function publicClip(
  input: PublicClipInput,
  id: string,
  now: number,
): Promise<ReusedClips | undefined> {
  const { store, db, communityId } = input,
    key = keys(communityId).clip(id),
    record = await new MediaRepository(db, communityId).get(id);
  if (record.publicationConsent !== VIDEO_CONSENT || record.purpose !== "public-feed") return;
  refuseLocally(record, await activeCommunityAccount(db, record), now);
  const held = store.peekOutage<Proof>(key)?.value;
  if (
    (record.publicSong && isSongRefused(store, communityId, record.publicSong.postId)) ||
    (held && !same(held, record, await localSongs(db, communityId)))
  )
    store.drop(key);
  let stale = false;
  const proof = await store
    .read<Proof>(
      key,
      (check) => {
        const startedSeq = songRefusalSeq(store, communityId);
        const songStillAllowed = () =>
          !record.publicSong || !isSongRefused(store, communityId, record.publicSong.postId, startedSeq);
        check.guard?.(songStillAllowed);
        return proveUnder(input, check, async (config, media) => {
          const { value, songs, settled } = await settledSongs(db, communityId, () =>
            watched(() => media.provePublicClip(id)),
          );
          return () => {
            if (!settled || !songStillAllowed()) check.incomplete();
            return { config, record: canonical(withoutTrimNote(value.record)), songs, ...value.clip };
          };
        });
      },
      input.background,
      { outage: true, onStale: () => { stale = true; } },
    )
    .catch((error: unknown) => {
      throw reported(error);
    });
  if (record.publicSong && isSongRefused(store, communityId, record.publicSong.postId)) {
    store.drop(key);
    throw new CommunityError("community_authority_unavailable", 503);
  }
  return {
    config: proof.config,
    ...(stale ? { stale: true as const } : {}),
    reuse: {
      proof: async (record) =>
        !(record.publicSong && isSongRefused(store, communityId, record.publicSong.postId)) &&
        same(proof, record, await localSongs(db, communityId))
          ? proof
          : undefined,
    },
  };
}

/** Opens and closes on one configuration, as every public media answer does.
 * Nothing is kept before the closing check has passed. */
async function proveUnder<T>(
  input: PublicClipInput,
  check: PublicCheck,
  prove: (config: CommunityConfig, media: CommunityMedia) => Promise<() => T>,
): Promise<T> {
  const config = await input.configuration();
  retireOtherConfigurations(input.store, config, check.startedAt);
  const runtime = await input.runtime(config);
  await runtime.current?.();
  const keep = await prove(config, runtime.media);
  try {
    await runtime.current?.();
  } catch (error) {
    // The community has moved to another configuration meanwhile.
    if (error instanceof CommunityError && error.code === "dance_private_configuration_changed")
      retireCommunity(input.store, input.communityId, check.startedAt);
    throw error;
  }
  return keep();
}

function refuseLocally(record: MediaRecord, active: boolean, now: number) {
  if (terminal(record) || now >= record.expiresAt) throw new MediaError("media_unavailable", 410);
  // Says no more than for a video that was taken away.
  if (!active) throw new MediaError("media_unavailable", 410);
  if (record.state !== "ready" || !record.renditionKey || !record.rendition)
    throw new MediaError("media_not_ready", 409);
}
/** The media API's own form for a refusal decided before it is reached. */
export function clipRefusal(request: Request, error: unknown) {
  if (error instanceof CommunityError) throw error;
  const known = error instanceof MediaError ? error : undefined;
  if (!known) logUnnamedError(request, error);
  return Response.json(
    { error: known?.code ?? "media_service_unavailable" },
    {
      status: known?.status ?? 503,
      headers: { "cache-control": "private, no-store", "x-content-type-options": "nosniff" },
    },
  );
}
