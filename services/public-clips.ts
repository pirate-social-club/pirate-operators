import { canonical, CommunityError } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import type { MediaRecord } from "../packages/community-media/contracts.ts";
import { MediaRepository } from "../packages/community-media/repository.ts";
import { MediaError, terminal } from "../packages/community-media/validation.ts";
import type { CommunityMedia, ProvedClip, PublicClipReuse } from "./community-media.ts";
import type { PublicReadPorts } from "./community-public.ts";
import { reported, watched } from "./public-chain-watch.ts";
import { localSongs, retireOtherConfigurations, settledSongs } from "./public-result-local.ts";
import type { PublicCheck, PublicResultStore } from "./public-result-store.ts";

interface Proof extends ProvedClip {
  readonly config: CommunityConfig;
  /** The clip's own row and the song rows it was proved with. */
  readonly record: string;
  readonly songs: string;
}
type Refused = Omit<Proof, "title" | "published">;
interface Page {
  readonly config: CommunityConfig;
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
}
/** Proved clips, and the configuration they were proved under. */
export interface ReusedClips {
  readonly config: CommunityConfig;
  readonly reuse: PublicClipReuse;
}

const keys = (communityId: string) => ({
  clip: (id: string) => `playback:${communityId}:${id}`,
  refused: (id: string) => `refused:${communityId}:${id}`,
  page: (limit: number) => `clips:${communityId}:${limit}`,
});
const same = (known: Refused | undefined, record: MediaRecord, songs: string) =>
  known !== undefined && known.songs === songs && known.record === canonical(record);

/** The first page of the public clip feed. Which clips it lists is read from
 * the community's database on every call; the store only says which of them the
 * chain has proved, each up to 90 s after its own proof. */
export async function publicClipFeed(
  input: PublicClipInput,
  limit: number,
): Promise<ReusedClips> {
  const { store, db, communityId } = input,
    key = keys(communityId),
    rows = await new MediaRepository(db, communityId).feed(limit);
  // Every listed clip needs an answer for exactly the rows there are now.
  if (store.peek<Page>(key.page(limit))) {
    const songs = await localSongs(db, communityId);
    if (
      !rows.every(
        (row) =>
          same(store.peek<Proof>(key.clip(row.id)), row, songs) ||
          same(store.peek<Refused>(key.refused(row.id)), row, songs),
      )
    )
      store.drop(key.page(limit));
  }
  // What this request proved itself, in case it may not be kept.
  const own = new Map<string, Proof>();
  const page = await store
    .read<Page>(key.page(limit), (check) => provePage(input, limit, check, own), input.background)
    .catch((error: unknown) => {
      throw reported(error);
    });
  const songs = await localSongs(db, communityId);
  return {
    config: page.config,
    reuse: {
      proof: async (record) =>
        [store.peek<Proof>(key.clip(record.id)), own.get(record.id)].find((known) =>
          same(known, record, songs),
        ),
    },
  };
}

async function provePage(
  input: PublicClipInput,
  limit: number,
  check: PublicCheck,
  own: Map<string, Proof>,
): Promise<Page> {
  const { store, db, communityId, reads } = input,
    key = keys(communityId);
  return proveUnder(input, check, async (config, media) => {
    const {
      value: answers,
      songs,
      settled,
    } = await settledSongs(db, communityId, async () => {
      const answers: { record: MediaRecord; clip?: ProvedClip; refused?: boolean }[] = [];
      for (const record of await media.ports.repository.feed(limit))
        try {
          answers.push(
            await watched(reads.client, () => media.provePublicClip(record.id)),
          );
        } catch (error) {
          answers.push({ record, refused: !store.unreachable(error) });
        }
      return answers;
    });
    return () => {
      // A clip that could not be asked about keeps the answer it has, no longer
      // than that one lasts, and this page is not kept without it.
      if (!settled || answers.some((answer) => answer.refused === false)) check.incomplete();
      for (const { record, clip, refused } of answers) {
        const known: Refused = { config, record: canonical(record), songs };
        if (clip) {
          own.set(record.id, { ...known, ...clip });
          if (settled) store.put(key.clip(record.id), { ...known, ...clip }, check.startedAt);
        } else if (refused) {
          store.refuse(key.clip(record.id), check.startedAt);
          if (settled) store.put(key.refused(record.id), known, check.startedAt);
        }
      }
      return { config };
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
  const { store, db, communityId, reads } = input,
    key = keys(communityId).clip(id),
    record = await new MediaRepository(db, communityId).get(id);
  if (!record.publicationConsent || record.purpose === "private-review") return;
  refuseLocally(record, await activeAccount(db, record.accountId), now);
  const held = store.peek<Proof>(key);
  if (held && !same(held, record, await localSongs(db, communityId))) store.drop(key);
  const proof = await store
    .read<Proof>(
      key,
      (check) =>
        proveUnder(input, check, async (config, media) => {
          const { value, songs, settled } = await settledSongs(db, communityId, () =>
            watched(reads.client, () => media.provePublicClip(id)),
          );
          return () => {
            if (!settled) check.incomplete();
            return { config, record: canonical(value.record), songs, ...value.clip };
          };
        }),
      input.background,
    )
    .catch((error: unknown) => {
      throw reported(error);
    });
  return {
    config: proof.config,
    reuse: {
      proof: async (record) =>
        same(proof, record, await localSongs(db, communityId)) ? proof : undefined,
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
      input.store.retire(
        (value) => (value as Partial<Page>).config?.communityId === input.communityId,
        check.startedAt,
      );
    throw error;
  }
  return keep();
}

/** The same query the installed Dance catalogue asks for an active account. */
async function activeAccount(db: D1Database, accountId: string) {
  return !!(await db
    .prepare(
      "SELECT 1 AS active FROM community_accounts a JOIN credential_bindings b ON b.account_id=a.account_id WHERE a.account_id=? AND b.namespace='moss' AND b.network=6343",
    )
    .bind(accountId)
    .first());
}
function refuseLocally(record: MediaRecord, active: boolean, now: number) {
  if (terminal(record) || now >= record.expiresAt) throw new MediaError("media_unavailable", 410);
  if (!active) throw new MediaError("media_account_inactive", 403);
  if (record.state !== "ready" || !record.renditionKey || !record.rendition)
    throw new MediaError("media_not_ready", 409);
}
/** The media API's own form for a refusal decided before it is reached. */
export function clipRefusal(error: unknown) {
  if (error instanceof CommunityError) throw error;
  const known = error instanceof MediaError ? error : undefined;
  return Response.json(
    { error: known?.code ?? "media_service_unavailable" },
    {
      status: known?.status ?? 503,
      headers: { "cache-control": "private, no-store", "x-content-type-options": "nosniff" },
    },
  );
}
