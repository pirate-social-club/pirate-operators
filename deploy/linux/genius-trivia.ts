// Behavioral references: the earlier enrichment pipeline's Genius search,
// trivia-utils DOM handling and generate-trivia source checks. This path
// selects facts locally. It never sends annotations to another provider.
import { randomInt } from "node:crypto";
import { readBoundedStream } from "../../packages/community/ipfs.ts";
import type { SongTrivia, TriviaQuestion } from "../../packages/community/song-trivia.ts";

export type GeniusTransport = (request: Request) => Promise<Response>;
type RecordData = Record<string, unknown>;
const record = (value: unknown): RecordData =>
  value && typeof value === "object" && !Array.isArray(value) ? value as RecordData : {};
const rows = (value: unknown) => Array.isArray(value) ? value.map(record) : [];
const id = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;

class Declined extends Error {}

function client(token: string, send: GeniusTransport) {
  const signal = AbortSignal.timeout(12_000);
  return async (path: string, params: Record<string, string> = {}) => {
    const url = new URL(path, "https://api.genius.com");
    url.search = new URLSearchParams({ ...params, text_format: "plain" }).toString();
    const response = await send(new Request(url, {
      redirect: "error", signal,
      headers: { authorization: "Bearer " + token, accept: "application/json" },
    }));
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) throw new Declined();
      throw Error("genius_unavailable");
    }
    const bytes = await readBoundedStream(response.body, 2_000_000);
    const data = record(JSON.parse(new TextDecoder().decode(bytes)));
    const status = record(data.meta).status;
    if (status === 401 || status === 403) throw new Declined();
    if (status !== 200) throw Error("genius_invalid_reply");
    return record(data.response);
  };
}

export async function checkGenius(token: string, send: GeniusTransport) {
  try {
    // Client access tokens can search without an OAuth account scope.
    const result = await client(token, send)("/search", { q: "music", per_page: "1" });
    return Array.isArray(result.hits) ? "ok" : "unavailable";
  } catch (error) {
    return error instanceof Declined ? "declined" : "unavailable";
  }
}

const normalized = (s: unknown) => typeof s === "string"
  ? s.normalize("NFKC").toLowerCase().replace(/[\u200B-\u200D\uFEFF]/gu, "")
      .replace(/['’]/gu, "").replace(/[^\p{L}\p{N}\p{M}]+/gu, " ").trim()
  : "";
// Keep live, remix, acoustic and translated editions distinct.
const clean = (s: string) => s.replace(/\s*(?:[-–—]|\()\s*(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?\)?$/iu, "")
  .replace(/\s*[(\[](?:feat\.?|ft\.?|featuring)\s+[^)\]]+[)\]]$/iu, "").trim();
function matches(song: RecordData, title: string, artist: string) {
  if (!id(song.id) || typeof song.title !== "string" || !normalized(title) || !normalized(artist)) return false;
  if (normalized(clean(song.title)) !== normalized(title)) return false;
  return [record(song.primary_artist).name, song.artist_names].some(name => normalized(name) === normalized(artist));
}

function flatten(node: unknown, depth = 0): string {
  if (depth > 12) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(child => flatten(child, depth + 1)).join(" ");
  const { children, tag } = record(node);
  if (tag === "a" || tag === "blockquote" || tag === "img") return "";
  return Array.isArray(children) ? children.map(child => flatten(child, depth + 1)).join(" ") : "";
}

// The annotation selects a topic. Original clues make each question playable
// without opening the source or reproducing annotated lines or comments.
const topics: [string, Record<string, string>][] = [
  ["instrument", {
    Saxophone: "has a single reed and a conical brass body",
    Trumpet: "typically has three valves and a mouthpiece the player buzzes into",
    Violin: "is the smallest, highest member of the standard orchestral string section",
    Cello: "is usually bowed while resting on a floor spike between the player’s knees",
    Flute: "is played by blowing across a hole while holding it sideways",
    Piano: "has keys that trigger hammers to strike strings",
    Clarinet: "has a single reed and a mostly cylindrical bore",
    Harmonica: "uses reeds that sound as you breathe in and out through small holes",
    Guitar: "typically has six strings stretched along a fretted neck",
    Banjo: "has strings stretched over a drum-like head",
    Harp: "has a triangular frame with a separate string for each note",
  }],
  ["literary device", {
    Metaphor: "describes one thing as another to draw a comparison",
    Simile: "compares two things using words such as “like” or “as”",
    Alliteration: "repeats the opening consonant sounds of nearby words",
    Personification: "gives human traits to something nonhuman",
    Hyperbole: "uses deliberate exaggeration for emphasis",
    Onomatopoeia: "uses words that imitate sounds",
    Oxymoron: "pairs apparently contradictory terms",
    "Double entendre": "gives a phrase two possible meanings, often with one left implicit",
  }],
  ["production technique", {
    Sampling: "reuses part of an existing sound recording in a new track",
    Overdubbing: "adds a new performance to a previously recorded track",
    "Pitch shifting": "raises or lowers the notes in a recording",
    "Vocal layering": "stacks several vocal parts to build a fuller sound",
    "Sidechain compression": "uses one signal to control the volume reduction on another",
    "Double tracking": "records the same part twice to thicken its sound",
  }],
  ["sport", {
    Baseball: "uses a diamond with four bases",
    Basketball: "awards three points for a shot from beyond the arc",
    Boxing: "takes place in a ring and can end in a knockout",
    Soccer: "uses a penalty spot in front of each goal",
    Tennis: "uses the score “deuce” at forty all",
    Cricket: "has a batter defending a wicket made of three stumps",
    Hockey: "uses a puck when played on ice",
    Golf: "calls a score of one under par on a hole a birdie",
  }],
];

function shuffled<T>(values: readonly T[]) {
  const items = [...values];
  for (let i = items.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [items[i], items[j]] = [items[j]!, items[i]!];
  }
  return items;
}
function question(prompt: string, answer: string, others: readonly string[], referentId?: number): TriviaQuestion {
  const choices = shuffled([answer, ...shuffled(others).slice(0, 3)]);
  return { prompt, choices, answer: choices.indexOf(answer), ...(referentId ? { referentId } : {}) };
}

function annotated(songId: number, refs: RecordData[]) {
  const sources = refs.flatMap(ref => {
    if (!id(ref.id) || (ref.song_id != null && ref.song_id !== songId) ||
        (record(ref.annotatable).id != null && record(ref.annotatable).id !== songId)) return [];
    const referentId = ref.id;
    return rows(ref.annotations).flatMap(note => {
      const verified = note.verified === true || ref.classification === "verified";
      const votes = typeof note.votes_total === "number" ? note.votes_total : 0;
      if (!verified && votes < 2) return [];
      const body = record(note.body);
      const text = normalized(typeof body.plain === "string" ? body.plain : flatten(body.dom));
      return text.length >= 32 ? [{ text: " " + text + " ", referentId, votes, verified }] : [];
    });
  }).sort((a, b) => Number(b.verified) - Number(a.verified) || b.votes - a.votes);
  const result: TriviaQuestion[] = [];
  for (const [topic, clues] of topics) {
    const labels = Object.keys(clues);
    const mentioned = (s: typeof sources[number], label: string) => s.text.includes(" " + label.toLowerCase() + " ");
    const other = labels.filter(label => !sources.some(s => mentioned(s, label)));
    if (other.length < 3) continue;
    const source = sources.find(s => labels.some(label => mentioned(s, label)));
    const correct = source && labels.find(label => mentioned(source, label));
    if (source && correct)
      result.push(question(`Which ${topic} in the Genius annotation ${clues[correct]}?`, correct, other, source.referentId));
  }
  return result;
}

export async function generateGeniusTrivia(token: string, send: GeniusTransport, rawTitle: string, artist: string): Promise<SongTrivia | null> {
  const get = client(token, send), title = clean(rawTitle);
  if (!normalized(title) || !normalized(artist)) return null;
  const search = await get("/search", { q: title + " " + artist });
  if (!Array.isArray(search.hits)) throw Error("genius_search_unavailable");
  const ids = new Set(rows(search.hits).filter(hit => hit.type === "song").map(hit => record(hit.result))
    .filter(song => matches(song, title, artist)).map(song => song.id));
  const [songId] = ids;
  if (ids.size !== 1 || !id(songId)) return null;
  const song = record((await get("/songs/" + songId)).song);
  if (song.id !== songId || !matches(song, title, artist)) return null;
  const refs: RecordData[] = [];
  for (let page = 1; page <= 3; page++) {
    const data = await get("/referents", { song_id: String(songId), per_page: "50", page: String(page) });
    if (!Array.isArray(data.referents)) throw Error("genius_annotations_unavailable");
    refs.push(...rows(data.referents));
    if (data.next_page !== page + 1 && data.referents.length < 50) break;
  }
  const questions = annotated(songId, refs);
  // Use only directions explicitly present in the data. A song sampled by
  // another recording need not itself contain a sample.
  const relationships = new Map([
    ["samples", "It samples another track"],
    ["interpolates", "It interpolates another track"],
    ["cover_of", "It covers another song"],
    ["remix_of", "It remixes another track"],
    ["references", "It references another song"],
  ]);
  const present = new Set<string>(), absent = new Set<string>();
  for (const link of rows(song.song_relationships)) {
    const type = link.relationship_type ?? link.type;
    const label = typeof type === "string" && relationships.get(type);
    if (!label || !Array.isArray(link.songs)) continue;
    if (!link.songs.length) absent.add(label);
    else if (rows(link.songs).some(item => id(item.id) && item.id !== songId)) present.add(label);
  }
  const other = [...absent].filter(label => !present.has(label));
  if (present.size && other.length >= 3)
    questions.push(question("Which connection to another recording does Genius list?", [...present][0]!, other));
  const date = record(song.release_date_components);
  const iso = typeof song.release_date === "string" ? /^(\d{4})(?:-(\d{2})-\d{2})?$/.exec(song.release_date) : null;
  const year = date.year ?? Number(iso?.[1]);
  const month = date.month ?? Number(iso?.[2]);
  if (id(year) && year >= 1850 && year <= new Date().getUTCFullYear()) {
    const near = [-5, -4, -3, -2, -1, 1, 2, 3, 4, 5].map(n => year + n).filter(y => y <= new Date().getUTCFullYear());
    questions.push(question("What release year does Genius list for this song?", String(year), near.map(String)));
  }
  const producers = rows(song.producer_artists);
  if (producers.length && producers.every(p => id(p.id))) {
    const count = new Set(producers.map(p => p.id)).size;
    const alternatives = Array.from({ length: 6 }, (_, i) => Math.max(1, count - 3) + i).filter(n => n !== count);
    questions.push(question("How many producers does Genius credit on this track?", String(count), alternatives.map(String)));
  }
  if (questions.length < 3 && id(month) && month <= 12) {
    const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    questions.push(question("Which release month does Genius list?", months[month - 1]!, months.filter((_, i) => i !== month - 1)));
  }
  return questions.length ? { songId, questions: questions.slice(0, 5) } : null;
}
