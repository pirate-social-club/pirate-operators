import { canonical } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { reported, watched } from "./public-chain-watch.ts";
import { localSongs, settledSongs } from "./public-result-local.ts";
import type { PublicResultStore } from "./public-result-store.ts";

interface Kept<T> {
  readonly config: CommunityConfig;
  /** The song rows of the community's own database it was proved with. */
  readonly songs: string;
  readonly value: T;
}
/** What of a song was proved: that it is published, what its sound file holds,
 * or that a dance's chosen song is the one on the chain. */
type Kind = "song" | "songfacts" | "songdance";
export type KeptSongProofs = <T>(
  kind: Kind,
  id: string,
  config: CommunityConfig,
  prove: () => Promise<T>,
  /** Whether this answer is a proof. One that is not is given and not kept. */
  proved?: (value: T) => boolean,
) => Promise<T>;

const keyOf = (kind: Kind, communityId: string, id: string) => `${kind}:${communityId}:${id}`;

/** One song as the chain has proved it, for 90 s at most, like the public feed,
 * and only under the caller's own configuration and for exactly the song rows
 * there are now. It says what a published song is, never what anybody may do:
 * whoever asks is checked by the caller every time, and a new lesson, a take and
 * a post prove their song again. Never use it for permission, money, or anything
 * that is signed. */
export function keptSongProofs(input: {
  store: PublicResultStore;
  db: D1Database;
  background: (refresh: Promise<unknown>) => void;
}): KeptSongProofs {
  const { store, db } = input;
  return async <T>(
    kind: Kind,
    id: string,
    config: CommunityConfig,
    prove: () => Promise<T>,
    proved: (value: T) => boolean = () => true,
  ) => {
    const { communityId } = config,
      key = keyOf(kind, communityId, id),
      under = canonical(config),
      fits = async (kept: Kept<T>) =>
        canonical(kept.config) === under && kept.songs === (await localSongs(db, communityId));
    const held = store.peek<Kept<T>>(key);
    if (held && !(await fits(held))) store.drop(key);
    const ask = () =>
      store
        .read<Kept<T>>(
          key,
          async (check) => {
            const { value, songs, settled } = await settledSongs(db, communityId, () => watched(prove));
            if (!settled || !proved(value)) check.incomplete();
            return { config, songs, value };
          },
          input.background,
        )
        .catch((error: unknown) => {
          throw reported(error);
        });
    let kept = await ask();
    // It may come from a check another request began before the last change.
    if (!(await fits(kept))) {
      store.drop(key);
      kept = await ask();
    }
    // Several requests share it, and none may change it for another.
    return structuredClone(kept.value);
  };
}

/** Keeps the songs that a check of the whole feed has proved on the way. */
export function keepSongs<T extends { readonly post: { readonly postId: string } }>(
  store: PublicResultStore,
  config: CommunityConfig,
  songs: string,
  records: readonly T[],
  verifiedAt: number,
) {
  for (const record of records) {
    const kept: Kept<T[]> = { config, songs, value: [record] };
    store.put(keyOf("song", config.communityId, record.post.postId), kept, verifiedAt);
  }
}
