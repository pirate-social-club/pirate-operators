/** A song's cover, only ever from this community's own address for that song. */
export function songArtworkSrc(song: {
  readonly manifest: { readonly postId: string };
  readonly artworkUrl?: string;
}): string | undefined {
  const own = `/api/public/posts/${song.manifest.postId}/artwork`;
  return song.artworkUrl === own ? own : undefined;
}
