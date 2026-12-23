/** Types for the frozen page code. Its results stay loose on purpose: a test
 * states what an old page must still get. */
export interface FrozenListenerConfig {
  readonly schema: "pirate.listener-entrance-config/1";
  readonly canonicalOrigin: string;
  readonly expectedCommunityId?: string;
}
export interface FrozenListenerSong {
  readonly manifest: {
    readonly schema: string;
    readonly postId: string;
    readonly authorId: string;
    readonly title: string;
  };
  readonly audioUrl: string;
  readonly lyricsText?: string;
}
export interface FrozenListenerSnapshot {
  readonly community: { readonly communityId: string; readonly name: string };
  /** Posts that the page left out without telling the visitor. */
  readonly skippedPostCount: number;
  readonly feed: { readonly posts: readonly FrozenListenerSong[] };
  /** Undefined when the page could not read the author names. */
  readonly authors?: {
    readonly rows: readonly { readonly authorId: string; readonly displayName?: string }[];
  };
}
export function parseListenerConfig(raw: unknown): FrozenListenerConfig;
export function fetchListenerCommunity(
  config: FrozenListenerConfig,
  fetcher?: typeof fetch,
  signal?: AbortSignal,
): Promise<FrozenListenerSnapshot>;
/** The address the player opens. It throws for an address the page refuses. */
export function canonicalAudioUrl(
  canonicalOrigin: string,
  postId: string,
  audioUrl: string,
): string;
