// Genius, for the owner's own client access token. Reads only: search, one song
// and its annotations. It never opens a page of genius.com and keeps no lyrics.
// The shape of real answers has not been checked with a real token yet. A field
// that is missing ends the read, so a wrong guess here yields no questions.
import { songReference } from "../../packages/community/genius-reference.ts";
import { readBoundedStream } from "../../packages/community/ipfs.ts";
import { triviaPageSize } from "../../packages/community/song-trivia.ts";
import type { Transport } from "./trivia-router.ts";

type Row = Record<string, unknown>;
const row = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
class Declined extends Error {}

async function get(token: string, send: Transport, target: string | URL, signal: AbortSignal) {
  const url = new URL(target, "https://api.genius.com");
  if (url.origin !== "https://api.genius.com") throw Error("genius_origin");
  const response = await send(new Request(url, { redirect: "error", signal,
    headers: { authorization: "Bearer " + token, accept: "application/json" } }));
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) throw new Declined();
    throw Error("genius_unavailable");
  }
  const data = row(JSON.parse(new TextDecoder().decode(await readBoundedStream(response.body, 2_000_000))));
  const status = row(data.meta).status;
  if (status === 401 || status === 403) throw new Declined();
  if (status !== 200) throw Error("genius_unavailable");
  return row(data.response);
}

export async function checkGenius(token: string, send: Transport): Promise<"ok" | "offline" | "rejected"> {
  try {
    const { hits } = await get(token, send, "/search?q=music&per_page=1", AbortSignal.timeout(12_000));
    return Array.isArray(hits) ? "ok" : "offline";
  } catch (error) { return error instanceof Declined ? "rejected" : "offline"; }
}

/** The song behind a link, from the search. Only the very same link counts. */
export async function geniusSong(token: string, send: Transport, reference: string): Promise<number | null> {
  const words = new URL(reference).pathname.slice(1).replace(/-lyrics$/iu, "");
  const query = new URLSearchParams({ q: decodeURIComponent(words).replaceAll("-", " "), per_page: "20" });
  const { hits } = await get(token, send, "/search?" + query, AbortSignal.timeout(12_000));
  if (!Array.isArray(hits)) throw Error("genius_unavailable");
  const same = hits.map(hit => row(row(hit).result)).find(song => songReference(song.url)?.toLowerCase() === reference.toLowerCase());
  return Number.isSafeInteger(same?.id) ? Number(same!.id) : null;
}

/** Answers the reader's own requests in the reader's own terms. */
export async function geniusRead(token: string, send: Transport, request: Request): Promise<Response> {
  const url = new URL(request.url), wrap = (response: Row) => Response.json({ meta: { status: 200 }, response });
  try {
    const data = await get(token, send, url, request.signal);
    if (url.pathname !== "/referents") return wrap(data);
    if (!Array.isArray(data.referents)) return wrap({});
    let next: number | null = null;
    if (data.referents.length === triviaPageSize) {
      // The answer does not say whether it was the last page. A full page may be.
      const page = Number(url.searchParams.get("page")) + 1;
      url.searchParams.set("page", String(page));
      const { referents } = await get(token, send, url, request.signal);
      if (!Array.isArray(referents)) return wrap({});
      if (referents.length) next = page;
    }
    const referents = data.referents.map(value => {
      const { id, song_id, is_description, annotatable, annotations } = row(value);
      return {
        id, song_id, type: is_description === true ? "description" : is_description === false ? "lyric" : undefined,
        ...(row(annotatable).id === undefined ? {} : { annotatable: { id: row(annotatable).id } }), hidden: false, deleted: false,
        annotations: Array.isArray(annotations) && annotations.map(note => {
          const { id, state, verified, votes_total, body } = row(note);
          // Genius sends only what it shows. Any state it adds counts as not accepted.
          return { id, state: state === "accepted" || state === "rejected" ? state : typeof state === "string" ? "unreviewed" : undefined,
            verified, votes_total, hidden: false, deleted: false, body: { plain: row(body).plain } };
        }),
      };
    });
    return wrap({ referents, next_page: next });
  } catch (error) {
    return error instanceof Declined ? Response.json({}, { status: 403 }) : Response.json({}, { status: 502 });
  }
}
