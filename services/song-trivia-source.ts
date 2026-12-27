import { recordingLabel as label, songReference } from "../packages/community/genius-reference.ts";

export interface RecordingLookup {
  /** Read Genius song metadata by ID through a fixed provider origin. */
  song: (songId: number) => Promise<unknown>;
  /** Optional trusted provider lookup. Its result still needs URL proof. */
  identify?: (canonical: string) => Promise<number | null>;
}

export async function checkRecording(
  input: unknown, expected: { title: string; artist: string }, lookup: RecordingLookup,
) {
  const reference = songReference(input);
  if (!reference || !label(expected.title) || !label(expected.artist)) return { kind: "invalid" } as const;
  const byLink = reference.startsWith("https://");
  try {
    const id = byLink ? await lookup.identify?.(reference) : Number(reference);
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) return { kind: "needs_id" } as const;
    const song = await lookup.song(id) as {
      id?: unknown; title?: unknown; primary_artist?: { name?: unknown }; url?: unknown;
    } | null;
    if (!song || !Number.isSafeInteger(song.id) || Number(song.id) <= 0 || !label(song.title) ||
        !label(song.primary_artist?.name) || (byLink && (typeof song.url !== "string" ||
          !/^https:\/\//iu.test(song.url) || !songReference(song.url)))) return { kind: "unavailable" } as const;
    if (song.id !== id || label(song.title) !== label(expected.title) ||
        label(song.primary_artist?.name) !== label(expected.artist) ||
        (byLink && songReference(song.url) !== reference)) return { kind: "mismatch" } as const;
    return { kind: "matched", songId: id, title: expected.title, artist: expected.artist } as const;
  } catch {
    return { kind: "unavailable" } as const;
  }
}
