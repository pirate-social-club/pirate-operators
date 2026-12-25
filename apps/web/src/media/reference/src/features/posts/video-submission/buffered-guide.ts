export interface BufferedGuideSource {
  readonly url: string;
  /** The same complete, bounded download behind url; decoders need no Blob fetch. */
  readonly blob: Blob;
  readonly expiresAtSeconds?: number;
  release(): void;
}
export type GuideSourcePreparation = (
  postId: string,
  signal: AbortSignal,
) => Promise<BufferedGuideSource>;
