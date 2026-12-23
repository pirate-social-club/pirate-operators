/** The shape of a song, as one height from 0 to 1 for each short slice of it.
 *
 * This is a drawing that helps the author find a part of the song. Nothing is
 * decided from it, so a song that cannot be decoded gives no heights and the
 * control works without them. The browser's own decoder does the work. */
export const WAVEFORM_SLICE_MS = 750;

/** Longer songs would hold too much decoded sound in a phone's memory. */
const MAX_SONG_MS = 20 * 60_000;
export const canDrawSong = (songDurationMs: number): boolean =>
  songDurationMs > 0 && songDurationMs <= MAX_SONG_MS;

export const waveformSlices = (songDurationMs: number): number =>
  Math.max(1, Math.round(songDurationMs / WAVEFORM_SLICE_MS));

/** Loudness of each slice against the loudest one. */
export function songHeights(
  channels: readonly Float32Array[],
  slices: number,
): readonly number[] {
  const length = channels[0]?.length ?? 0;
  const loudness = Array.from({ length: slices }, (_, slice) => {
    const from = Math.floor((slice * length) / slices);
    const to = Math.floor(((slice + 1) * length) / slices);
    let sum = 0;
    for (const channel of channels)
      for (let at = from; at < to; at += 1) sum += channel[at]! ** 2;
    return Math.sqrt(sum / Math.max(1, (to - from) * channels.length));
  });
  const loudest = Math.max(...loudness);
  return loudest > 0 ? loudness.map((each) => each / loudest) : loudness;
}

/** A context that decodes at a low rate, which keeps the decoded song small.
 * Browsers differ in the lowest rate they accept. */
function decoder(): OfflineAudioContext | null {
  if (typeof OfflineAudioContext === "undefined") return null;
  for (const rate of [8_000, 22_050, 44_100])
    try {
      return new OfflineAudioContext(1, 1, rate);
    } catch {
      // Try the next rate.
    }
  return null;
}

/** Reads and decodes the whole song, so ask once for each song. The slices come
 * from the decoded sound: a length learned later needs no second decode. */
export async function readSongHeights(
  readBytes: (signal: AbortSignal) => Promise<Blob>,
  signal: AbortSignal,
): Promise<readonly number[] | null> {
  const context = decoder();
  if (!context) return null;
  try {
    const bytes = await (await readBytes(signal)).arrayBuffer();
    signal.throwIfAborted();
    const song = await context.decodeAudioData(bytes);
    signal.throwIfAborted();
    return songHeights(
      Array.from({ length: song.numberOfChannels }, (_, channel) =>
        song.getChannelData(channel),
      ),
      waveformSlices(song.duration * 1_000),
    );
  } catch {
    return null;
  }
}
