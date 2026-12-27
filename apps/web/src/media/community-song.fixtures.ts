// Stand-ins for the song composer's stories and tests: a community's song
// service and a browser's saved storage. The composer above them is the real one.
// The service follows the upload protocol: one upload per first request key, one
// job per upload, and a busy upload refused for a while.
import type { CommunityHostContext } from "./community-contracts.ts";
import { OWNER_RELEASE_POLICY } from "./community-contracts.ts";

export function browser() {
  const cells = new Map<string, unknown>();
  const tails = new Map<string, Promise<unknown>>();
  const faults = { refuseWrites: false };
  const database = {
    close() {},
    createObjectStore() {},
    transaction() {
      const writes: [string, unknown][] = [];
      let aborted = false;
      const tx: Record<string, unknown> = {
        abort: () => { aborted = true; },
        objectStore: () => ({
          get(key: string) {
            const request: Record<string, unknown> = {};
            queueMicrotask(() => {
              request.result = cells.get(key);
              (request.onsuccess as (() => void) | undefined)?.();
              queueMicrotask(() => {
                if (aborted) return (tx.onabort as (() => void) | undefined)?.();
                for (const [written, value] of writes) cells.set(written, value);
                (tx.oncomplete as (() => void) | undefined)?.();
              });
            });
            return request;
          },
          put(value: unknown, key: string) {
            if (faults.refuseWrites) throw new DOMException("Full", "QuotaExceededError");
            writes.push([key, value]);
            return {};
          },
        }),
      };
      return tx;
    },
  };
  return {
    faults,
    saved: () => [...cells.values()].map((cell) => (cell as { value: unknown }).value).find(Boolean) ?? null,
    platform: () => ({
      indexedDB: {
        open() {
          const request: Record<string, unknown> = {};
          queueMicrotask(() => {
            request.result = database;
            (request.onsuccess as (() => void) | undefined)?.();
          });
          return request;
        },
      } as unknown as IDBFactory,
      locks: {
        request(name: string, _options: unknown, callback: (lock: unknown) => Promise<unknown>) {
          const next = (tails.get(name) ?? Promise.resolve()).catch(() => {}).then(() => callback({}));
          tails.set(name, next);
          return next;
        },
      } as unknown as LockManager,
    }),
  };
}

export type Step = "reserve" | "audio" | "instrumental" | "vocals" | "seal" | "job" | "list" | "item" | "cover" | "stem";
type Fault = "drop" | "lose" | number | { error: string };

const community = "0x" + "11".repeat(32);
const author = "0x" + "22".repeat(20);

export function service() {
  interface Upload {
    submissionId: string;
    postId: string;
    key: string;
    title: string;
    audio: boolean;
    stems: Record<string, { slot: string; state: string; sha256: string; byteLength: number }>;
    jobId: string | null;
    leased: Set<string>;
    uploading?: boolean;
    choices: { artist: string | null; artwork: string | null; revision: string; artworkRemoved?: boolean; artistRemoved?: boolean };
  }
  const uploads: Upload[] = [];
  // Uploads the community has deleted, and ones it is part way through deleting.
  const removed = new Set<string>(), sweeping = new Set<string>();
  const keys: string[] = [];
  const requests: string[] = [];
  const faults = new Map<Step, Fault[]>();
  const holds = new Map<Step, Promise<void>>();
  const state = { phase: "admission", errorCode: null as string | null, hideJob: false, inFeed: true, posted: false, listsPosted: false };
  const step = (method: string, path: string): Step | null => {
    if (path === "/api/uploads") return method === "POST" ? "reserve" : "list";
    if (path.endsWith("/audio")) return "audio";
    if (method === "PUT" && path.endsWith("/instrumental")) return "instrumental";
    if (method === "PUT" && path.endsWith("/vocals")) return "vocals";
    if (method === "POST" && /\/stems\/(instrumental|vocals)$/.test(path)) return "stem";
    if (path.endsWith("/seal")) return "seal";
    if (path.startsWith("/api/jobs/")) return "job";
    if (path.endsWith("/artwork")) return "cover";
    if (method === "GET" && /^\/api\/uploads\/[^/]+$/.test(path)) return "item";
    return null;
  };
  const answer = (path: string, method: string, init?: RequestInit): Response => {
    if (path === "/api/uploads" && method === "POST") {
      const key = new Headers(init?.headers).get("idempotency-key")!;
      keys.push(key);
      let upload = uploads.find((row) => row.key === key && !removed.has(row.submissionId));
      if (!upload) {
        const n = uploads.length + 1;
        upload = {
          submissionId: `submission-${n}`,
          postId: "0x" + String(n).repeat(64).slice(0, 64),
          key,
          title: JSON.parse(String(init?.body)).title,
          audio: false,
          stems: {},
          jobId: null,
          leased: new Set(),
          choices: { artist: null, artwork: null, revision: "initial" },
        };
        uploads.push(upload);
      }
      return Response.json({ submissionId: upload.submissionId, postId: upload.postId, state: "reserved" });
    }
    // The list holds only the latest twenty.
    if (path === "/api/uploads")
      return Response.json({
        uploads: uploads.filter((row) => !removed.has(row.submissionId)).slice(-20).reverse().map((row) => ({
          submissionId: row.submissionId,
          postId: row.postId,
          title: row.title,
          state: sweeping.has(row.submissionId) || row.uploading || row.leased.has("audio") ? "uploading" : row.audio ? "uploaded" : "reserved",
          jobId: state.hideJob ? null : row.jobId,
        })),
      });
    if (path.startsWith("/api/jobs/")) {
      const upload = uploads.find((row) => path.endsWith(encodeURIComponent(row.jobId ?? "")) && row.jobId)!;
      return Response.json({
        schema: "pirate.publication-job-view/1",
        jobId: upload.jobId,
        submissionId: upload.submissionId,
        postId: upload.postId,
        phase: state.phase,
        errorCode: state.errorCode,
        // As the server answers: no resume for a saved song or a permission wait.
        resumable: state.phase === "uncertain" &&
          !["publication_outdated_posted", "publication_permission_ended", "publication_upload_unclear"].includes(state.errorCode ?? ""),
        // Sent once the publication's receipt is confirmed, and then in every phase.
        ...(state.posted ? { posted: true } : {}),
      });
    }
    // A published song reaches the feed, which is what makes it read as posted.
    // With `listsPosted` a posted one does too, as from a server that lists it early.
    const shown = () => ((state.phase === "published" || (state.posted && state.listsPosted)) && state.inFeed ? uploads.filter((row) => row.jobId) : []);
    const transactionHash = "0x" + "33".repeat(32);
    if (path === "/api/feed")
      return Response.json({
        schema: "pirate.community-feed/1",
        communityId: community,
        posts: shown().map((row) => ({ manifest: { postId: row.postId, authorId: author }, transactionHash })),
      });
    if (path.startsWith("/api/public/posts/")) {
      const row = shown().find((entry) => path === `/api/public/posts/${entry.postId}/proof`);
      if (!row) return Response.json({ error: "not_found" }, { status: 404 });
      return Response.json({
        schema: "pirate.community-publication-proof/1",
        post: { communityId: community, postId: row.postId, authorId: author },
        transactionHash,
      });
    }
    const [, , , submissionId, kind, slot] = path.split("/");
    const upload = uploads.find((row) => row.submissionId === submissionId)!;
    if (!upload || removed.has(upload.submissionId))
      return Response.json({ error: "submission_not_found" }, { status: 404 });
    if (!kind)
      return Response.json({
        submissionId: upload.submissionId,
        postId: upload.postId,
        choices: upload.choices,
        state: sweeping.has(upload.submissionId) || upload.uploading || upload.leased.has("audio")
          ? "uploading"
          : upload.jobId ? "sealed" : upload.audio ? "uploaded" : "reserved",
      });
    // The sweep holds the row: its stems are already gone.
    if (sweeping.has(upload.submissionId)) {
      const refused = (error: string) => Response.json({ error }, { status: 409 });
      if (kind === "audio") return refused("upload_in_progress");
      if (kind === "seal") return refused("upload_not_complete");
      return slot ? refused("master_upload_required") : Response.json({ stems: [] });
    }
    if (kind === "artist") {
      const artist = JSON.parse(String(init?.body)).artist;
      Object.assign(upload.choices, { artist, revision: crypto.randomUUID() });
      return Response.json({ artist, revision: upload.choices.revision });
    }
    if (kind === "audio") {
      upload.uploading = false;
      upload.audio = true;
      return Response.json({ uploaded: true });
    }
    if (kind === "seal") {
      upload.jobId ??= `publication:${upload.submissionId}`;
      return Response.json({ jobId: upload.jobId, postId: upload.postId });
    }
    if (!slot) return Response.json({ stems: Object.values(upload.stems) });
    if (method === "POST") {
      const stem = (upload.stems[slot] ??= { slot, state: "reserved", ...JSON.parse(String(init?.body)) });
      return Response.json({ stem });
    }
    upload.stems[slot]!.state = "sealed";
    return Response.json({ sealed: true });
  };
  const cover = async (path: string, method: string, init?: RequestInit) => {
    if (removed.has(path.split("/")[3]!))
      return Response.json({ error: "submission_not_found" }, { status: 404 });
    const choices = uploads.find(row => row.submissionId === path.split("/")[3])!.choices;
    const revision = crypto.randomUUID();
    if (method === "DELETE") {
      Object.assign(choices, { artwork: null, artworkRemoved: true, revision });
      return Response.json({ artwork: null, revision });
    }
    const bytes = await (init!.body as File).arrayBuffer();
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const sha256 = "0x" + [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    Object.assign(choices, { artwork: sha256, artworkRemoved: false, revision });
    return Response.json({ artwork: { sha256 }, revision });
  };
  const transport: typeof fetch = async (input, init) => {
    const path = String(input), method = init?.method ?? "GET";
    const at = step(method, path);
    requests.push(`${method} ${path}`);
    const fault = at ? faults.get(at)?.shift() : undefined;
    // The connection failed before anything arrived. A file that was part way
    // through stays claimed until its lease runs out.
    if (fault === "drop") {
      const upload = uploads.find((row) => path.includes(`/${row.submissionId}/`));
      if (upload && at === "audio") upload.uploading = true;
      upload?.leased.add(at!);
      throw new TypeError("Failed to fetch");
    }
    // A service refusal before the server can accept a seal. A lost reply
    // or an unspecified 5xx after acceptance is a different fault.
    if (at === "seal" && fault === 503)
      return Response.json({ error: "owner_authorization_unavailable" }, { status: 503 });
    if (typeof fault === "number") return Response.json({ error: "refused" }, { status: fault });
    if (typeof fault === "object") return Response.json(fault, { status: 409 });
    if (method === "PUT" && at) {
      const upload = uploads.find((row) => path.includes(`/${row.submissionId}/`));
      if (upload?.leased.has(at))
        return Response.json({ error: "upload_in_progress" }, { status: 409 });
    }
    const reply =
      at === "cover" ? await cover(path, method, init) : answer(path, method, init);
    if (at && holds.has(at)) await holds.get(at);
    if (fault === "lose") throw new TypeError("Failed to fetch");
    return reply;
  };
  const count = (pattern: RegExp) => requests.filter((request) => pattern.test(request)).length;
  return {
    transport,
    uploads,
    requests,
    state,
    /** Publish requests received. */
    publishes: () => count(/^POST .*\/seal$/),
    jobs: () => uploads.filter((row) => row.jobId).length,
    writes: () => count(/^(POST|PUT|DELETE) /),
    sent: (step: "audio" | "instrumental" | "vocals") => count(new RegExp(`^PUT .*/${step}$`)),
    fail(at: Step, ...next: Fault[]) {
      faults.set(at, [...(faults.get(at) ?? []), ...next]);
    },
    /** Idempotency keys of the reservations asked for. */
    keys,
    /** A cleanup that has started on an upload and not finished. */
    sweep(submissionId: string) {
      sweeping.add(submissionId);
    },
    /** The cleanup of old uploads: everything never sent for publishing. */
    cleanUp() {
      for (const upload of uploads) if (!upload.jobId) removed.add(upload.submissionId);
    },
    remove(submissionId: string) {
      removed.add(submissionId);
    },
    /** The same account's newer songs, which push older ones off the list. */
    newerSongs(count: number) {
      for (let i = 0; i < count; i++) {
        const n = uploads.length + 1;
        uploads.push({
          submissionId: `submission-${n}`,
          postId: "0x" + String(n).padStart(64, "0"),
          key: `newer-${n}`,
          title: `Newer ${n}`,
          audio: false,
          stems: {},
          jobId: null,
          leased: new Set(),
          choices: { artist: null, artwork: null, revision: "initial" },
        });
      }
    },
    expireLeases() {
      for (const upload of uploads) upload.leased.clear();
    },
    hold(at: Step) {
      let release!: () => void;
      holds.set(at, new Promise<void>((resolve) => { release = resolve; }));
      return () => {
        holds.delete(at);
        release();
      };
    },
  };
}

export function hostContext(csrf = "csrf-1"): CommunityHostContext {
  return {
    community: { id: community, name: "Fixture", origin: "https://fixture.invalid" },
    language: "en",
    owner: { accountId: "22222222-2222-4222-8222-222222222222", authorId: author, communityId: community, generation: "1" },
    session: { authenticated: true, authorId: author, mossAddress: "moss", csrf, creator: null,
      pendingConnection: null, publicResults: "off", publisher: true },
    capabilities: { schema: "pirate.community-capabilities/1", upload: true, publication: true, signIn: true,
      creatorConnection: false, policyVersion: OWNER_RELEASE_POLICY },
    feed: { schema: "pirate.community-feed/1", communityId: community, posts: [] },
  };
}

export const mp3 = (name: string, size = 16) =>
  new File([new Uint8Array(size).fill(name.length)], `${name}.mp3`, { type: "audio/mpeg" });
