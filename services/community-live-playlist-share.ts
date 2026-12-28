/** Lets viewers in one isolate share one public playlist read, from the directory
 * check through to the verified bytes. The caller must check that the broadcast
 * is public before asking, and again before answering.
 *
 * Paid Live builds a writer per request, so the state lives here, by database.
 * Only plain bytes are shared: workerd cannot safely await another request's
 * I/O, so a waiting viewer looks at the slot from its own timer instead. */
export const PLAYLIST_SHARE_MS = 1_500;
/** A piece never changes under its reference, so viewers a few seconds behind
 * the first one can still have it. */
export const PIECE_SHARE_MS = 10_000;
const PIECE_BYTES = 32 * 1024 * 1024;
const LOOK_MS = 50;

interface Slot {
  /** What the publication record said when the read began. End changes it. */
  readonly version: string;
  readonly startedAtMs: number;
  readonly deadlineMs: number;
  result?: { readonly bytes: Uint8Array; readonly atMs: number };
}
type Slots = WeakMap<object, Map<string, Slot>>;
const databases: Slots = new WeakMap(), pieces: Slots = new WeakMap();

const within = (now: number, from: number, until: number) => now >= from && now < until;
const usable = (slot: Slot, now: number, keepMs: number) => slot.result
  ? within(now, slot.result.atMs, slot.result.atMs + keepMs)
  : within(now, slot.startedAtMs, slot.deadlineMs);

interface Share {
  readonly database: object;
  readonly broadcast: string;
  readonly version: string;
  /** The longest one viewer waits, for another's read and then its own. */
  readonly budgetMs: number;
  /** Does everything a viewer's own request must, and rejects if any of it fails. */
  readonly read: (budgetMs: number) => Promise<Uint8Array>;
  /** Keeps the read alive for waiting viewers if its own viewer leaves. */
  readonly waitUntil: (promise: Promise<unknown>) => void;
}
export const sharePlaylistRead = (input: Share) => share(databases, input, PLAYLIST_SHARE_MS);

/** One read of a private Live's piece for everybody who asks for it. The bytes
 * alone are shared: each viewer still proves the reader and checks that the
 * broadcast is public before an answer leaves. `version` names the boot. */
export const sharePieceRead = ({ reference, ...input }: Omit<Share, "broadcast"> & { readonly reference: string }) =>
  share(pieces, { ...input, broadcast: reference }, PIECE_SHARE_MS, PIECE_BYTES);

async function share(all: Slots, input: Share, keepMs: number, room = Infinity): Promise<Uint8Array> {
  const { database, broadcast, version } = input;
  let slots = all.get(database);
  if (!slots) all.set(database, slots = new Map());
  let now = Date.now();
  const deadlineMs = now + input.budgetMs;
  for (;;) {
    const slot = slots.get(broadcast);
    if (!slot || slot.version !== version || !usable(slot, now, keepMs)) break;
    if (slot.result) return slot.result.bytes;
    await new Promise(resolve => setTimeout(resolve, LOOK_MS));
    now = Date.now();
  }
  for (const [id, slot] of slots) if (!usable(slot, now, keepMs)) slots.delete(id);
  // Nothing is awaited between the last look and this claim, so one viewer reads.
  const own: Slot = { version, startedAtMs: now, deadlineMs };
  slots.set(broadcast, own);
  const reading = input.read(deadlineMs - now).then(bytes => {
    own.result = { bytes, atMs: Date.now() };
    // Drop the oldest results first. Reads under way hold nothing here yet.
    let held = 0;
    for (const slot of slots.values()) held += slot.result?.bytes.byteLength ?? 0;
    for (const [id, slot] of slots) {
      if (held <= room) break;
      if (!slot.result) continue;
      held -= slot.result.bytes.byteLength;
      slots.delete(id);
    }
    return bytes;
  }, error => {
    // Failures are not shared. The next viewer to look reads for itself.
    if (slots.get(broadcast) === own) slots.delete(broadcast);
    throw error;
  });
  input.waitUntil(reading.catch(() => undefined));
  return reading;
}
