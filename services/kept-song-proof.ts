import { canonical } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { reported, watched } from "./public-chain-watch.ts";
import { isSongRefused, localSongs, settledSongs, songRefusalSeq } from "./public-result-local.ts";
import { PUBLIC_RESULT_MAX_MS, type PublicResultStore } from "./public-result-store.ts";

interface Kept<T> {
  readonly config: CommunityConfig;
  /** The song rows of the community's own database it was proved with. */
  readonly songs: string;
  /** When the oldest proof it stands on began. */
  readonly provedAt: number;
  readonly value: T;
}
/** What of a song was proved: that it is published, what its sound file holds,
 * or that a dance's chosen song is the one on the chain. */
type Kind = "song" | "songfacts" | "songdance";
export interface KeptOptions<T> {
  /** Whether this answer is a proof. One that is not is given and not kept. */
  readonly proved?: (value: T) => boolean;
  /** Whether the database still agrees with it, beyond the song rows. */
  readonly holds?: (value: T) => Promise<boolean>;
  /** Hears when the answer given was proved. */
  readonly provedAt?: (at: number) => void;
}
export type KeptSongProofs = <T>(
  kind: Kind,
  id: string,
  config: CommunityConfig,
  /** Tells `standsOn` when a kept proof it builds on was made. */
  prove: (standsOn: (provedAt: number) => void) => Promise<T>,
  options?: KeptOptions<T>,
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
    prove: (standsOn: (provedAt: number) => void) => Promise<T>,
    { proved = () => true, holds = async () => true, provedAt }: KeptOptions<T> = {},
  ) => {
    const { communityId } = config,
      key = keyOf(kind, communityId, id),
      under = canonical(config),
      fits = async (kept: Kept<T>) =>
        !isSongRefused(store, communityId, id) &&
        store.now() - kept.provedAt <= PUBLIC_RESULT_MAX_MS &&
        canonical(kept.config) === under &&
        kept.songs === (await localSongs(db, communityId)) &&
        (await holds(kept.value));
    const held = store.peek<Kept<T>>(key);
    if (held && !(await fits(held))) store.drop(key);
    const ask = () =>
      store
        .read<Kept<T>>(
          key,
          async (check) => {
            const startedSeq = songRefusalSeq(store, communityId);
            check.guard?.(() => !isSongRefused(store, communityId, id, startedSeq));
            let since = check.startedAt;
            const { value, songs, settled } = await settledSongs(db, communityId, () =>
              watched(() => prove((at) => { since = Math.min(since, at); })));
            if (!settled || !proved(value) || isSongRefused(store, communityId, id, startedSeq))
              check.incomplete();
            return { config, songs, provedAt: since, value };
          },
          input.background,
        )
        .catch((error: unknown) => {
          throw reported(error);
        });
    for (let pass = 1; pass <= 2; pass++) {
      const found = await ask();
      if (await fits(found)) {
        provedAt?.(found.provedAt);
        // Several requests share it, and none may change it for another.
        return structuredClone(found.value);
      }
      // It may come from a check another request began before the last change.
      store.drop(key);
    }
    // Changed twice meanwhile: this request's own proof, which nobody shares.
    let since = store.now();
    const own = await prove((at) => { since = Math.min(since, at); });
    provedAt?.(since);
    return own;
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
    const kept: Kept<T[]> = { config, songs, provedAt: verifiedAt, value: [record] };
    store.put(keyOf("song", config.communityId, record.post.postId), kept, verifiedAt);
  }
}
