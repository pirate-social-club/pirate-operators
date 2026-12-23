// The page's own controller for a song that was already sent, talking to a real
// application in this process. Nothing the server answers is written by hand.
import { captureCommunityOwner, fileHash, type CommunityHostContext } from "../../apps/web/src/media/community-contracts.ts";
import { communityHttp } from "../../apps/web/src/media/community-http.ts";
import { CommunitySongController, type CommunitySongDraft } from "../../apps/web/src/media/community-song-controller.ts";
import { CATALOG_OWNER_POLICY_VERSION } from "../../packages/community/owner-policy.ts";

/** The part of a server fixture this needs. */
type Server = { application: { db: D1Database; fetch: (path: string, init?: RequestInit) => Promise<Response> } };
type Author = { cookie: string; session: { mossAddress: string; csrf: string } };

/** The page's own controller, holding this song as sent, on the real server. */
export async function page(f: Server, author: Author, song: { jobId: string; submissionId: string; audio: Uint8Array<ArrayBuffer> }) {
  const row = (await f.application.db
    .prepare("SELECT account_id,author_id,post_id FROM media_submissions WHERE submission_id=?")
    .bind(song.submissionId)
    .first<{ account_id: string; author_id: string; post_id: string }>())!;
  const communityId = (await (await f.application.fetch("/api/feed")).json() as { communityId: string }).communityId;
  const context: CommunityHostContext = {
    community: { id: communityId, name: "Fixture", origin: "https://fixture.invalid" },
    language: "en",
    owner: { accountId: row.account_id, authorId: row.author_id, communityId, generation: "one" },
    session: {
      authenticated: true, authorId: row.author_id, mossAddress: author.session.mossAddress, csrf: author.session.csrf,
      creator: null, pendingConnection: null, publicResults: "off", publisher: true,
    },
    capabilities: {
      schema: "pirate.community-capabilities/1", upload: true, publication: true, signIn: true,
      creatorConnection: false, policyVersion: CATALOG_OWNER_POLICY_VERSION,
    },
    feed: { schema: "pirate.community-feed/1", communityId, posts: [] },
  };
  const owner = captureCommunityOwner(() => context),
    asked: string[] = [],
    file = (name: string) => new File([song.audio], name, { type: "audio/mpeg" }),
    hash = await fileHash(file("a.mp3")),
    body: CommunitySongDraft["body"] = {
      title: "Actual Web2 first song", language: "en", lyrics: "We sail away", original: true,
      acceptedPolicy: CATALOG_OWNER_POLICY_VERSION, audioSha256: hash, audioBytes: song.audio.length,
    };
  let saved: CommunitySongDraft | null = {
    version: "pirate.community-song-draft/1", accountId: row.account_id, communityId, authorId: row.author_id,
    requestId: crypto.randomUUID(), body, bodyDigest: await fileHash(new Blob([JSON.stringify(body)])),
    files: { audio: file("a.mp3"), instrumental: file("i.mp3"), vocals: file("v.mp3") },
    hashes: { audio: hash, instrumental: hash, vocals: hash },
    submissionId: song.submissionId, postId: row.post_id, jobId: song.jobId,
    master: true, stems: { instrumental: true, vocals: true }, pending: null,
  };
  const controller = new CommunitySongController({
    owner,
    store: {
      exclusive: (work) => work(),
      load: async () => saved,
      save: async (next) => void (saved = next),
      remove: async () => void (saved = null),
    },
    http: communityHttp(owner, async (path, init) => {
      asked.push(`${init?.method ?? "GET"} ${String(path)}`);
      const headers = new Headers(init?.headers);
      headers.set("cookie", author.cookie);
      return f.application.fetch(String(path), { method: init?.method ?? "GET", headers, body: init?.body });
    }),
  });
  return { controller, asked, saved: () => saved };
}
