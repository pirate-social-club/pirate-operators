// A community's song service and a browser's saved storage, for driving the real
// composer. The service follows the upload protocol: one upload per first
// request key, one job per upload, and a busy upload refused for a while.

import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { vi } from "vitest";
import type { CommunityHostContext } from "../../src/media/community-contracts.ts";
import { OWNER_RELEASE_POLICY } from "../../src/media/community-contracts.ts";
import { CommunityComposerHost } from "../../src/media/community-host.tsx";
import { createCommunityComposerScope } from "../../src/media/community-composer-scope.ts";

// jsdom's files cannot read their own bytes.
if (!Blob.prototype.arrayBuffer)
  Blob.prototype.arrayBuffer = function (this: Blob) {
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(this);
    });
  };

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

export type Step = "reserve" | "audio" | "instrumental" | "vocals" | "seal" | "job" | "list";
type Fault = "drop" | "lose" | number | { error: string };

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
  }
  const uploads: Upload[] = [];
  const requests: string[] = [];
  const faults = new Map<Step, Fault[]>();
  const holds = new Map<Step, Promise<void>>();
  const state = { phase: "admission", hideJob: false };
  const step = (method: string, path: string): Step | null => {
    if (path === "/api/uploads") return method === "POST" ? "reserve" : "list";
    if (path.endsWith("/audio")) return "audio";
    if (method === "PUT" && path.endsWith("/instrumental")) return "instrumental";
    if (method === "PUT" && path.endsWith("/vocals")) return "vocals";
    if (path.endsWith("/seal")) return "seal";
    if (path.startsWith("/api/jobs/")) return "job";
    return null;
  };
  const answer = (path: string, method: string, init?: RequestInit): Response => {
    if (path === "/api/uploads" && method === "POST") {
      const key = new Headers(init?.headers).get("idempotency-key")!;
      let upload = uploads.find((row) => row.key === key);
      if (!upload) {
        const n = uploads.length + 1;
        upload = {
          submissionId: `submission-${n}`,
          postId: "0x" + String(n).repeat(64),
          key,
          title: JSON.parse(String(init?.body)).title,
          audio: false,
          stems: {},
          jobId: null,
          leased: new Set(),
        };
        uploads.push(upload);
      }
      return Response.json({ submissionId: upload.submissionId, postId: upload.postId, state: "reserved" });
    }
    if (path === "/api/uploads")
      return Response.json({
        uploads: uploads.map((row) => ({
          submissionId: row.submissionId,
          postId: row.postId,
          title: row.title,
          state: row.audio ? "uploaded" : "reserved",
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
        errorCode: null,
        resumable: state.phase === "uncertain",
      });
    }
    const [, , , submissionId, kind, slot] = path.split("/");
    const upload = uploads.find((row) => row.submissionId === submissionId)!;
    if (kind === "audio") {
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
  const transport: typeof fetch = async (input, init) => {
    const path = String(input), method = init?.method ?? "GET";
    const at = step(method, path);
    requests.push(`${method} ${path}`);
    const fault = at ? faults.get(at)?.shift() : undefined;
    // The connection failed before anything arrived. A file that was part way
    // through stays claimed until its lease runs out.
    if (fault === "drop") {
      const upload = uploads.find((row) => path.includes(`/${row.submissionId}/`));
      upload?.leased.add(at!);
      throw new TypeError("Failed to fetch");
    }
    if (typeof fault === "number") return Response.json({ error: "refused" }, { status: fault });
    if (typeof fault === "object") return Response.json(fault, { status: 409 });
    if (method === "PUT" && at) {
      const upload = uploads.find((row) => path.includes(`/${row.submissionId}/`));
      if (upload?.leased.has(at))
        return Response.json({ error: "upload_in_progress" }, { status: 409 });
    }
    const reply = answer(path, method, init);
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

const community = "0x" + "11".repeat(32);
export function hostContext(csrf = "csrf-1"): CommunityHostContext {
  const author = "0x" + "22".repeat(20);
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

export async function until(check: () => unknown, what = "condition") {
  await vi.waitFor(() => {
    flush();
    if (!check()) throw new Error(`Still waiting for ${what}`);
  }, { timeout: 4000, interval: 5 });
}

/** One browser tab showing the composer. */
export function tab(
  server: ReturnType<typeof service>,
  store: ReturnType<typeof browser>,
  options: { video?: boolean } = {},
) {
  const host = document.createElement("div");
  document.body.append(host);
  const [context, setContext] = createSignal(hostContext(), { ownedWrite: true });
  const [open, setOpen] = createSignal(true, { ownedWrite: true });
  const dispose = render(() => {
    const scope = createCommunityComposerScope({
      current: context,
      refreshFeed: async () => {},
      transport: server.transport,
      platform: store.platform,
      observeIntervalMs: 60_000,
    });
    return (
      <CommunityComposerHost
        scope={scope}
        open={open()}
        onOpenChange={setOpen}
        // Only the New post picker asks whether video can be posted here.
        video={options.video ? ({} as never) : undefined}
      />
    );
  }, host);
  const buttons = () => [...host.querySelectorAll("button")];
  const button = (name: string) =>
    buttons().find((entry) => (entry.getAttribute("aria-label") ?? entry.textContent?.trim()) === name);
  const input = (label: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  const choose = (label: string, file: File) => {
    const field = input(label);
    Object.defineProperty(field, "files", { configurable: true, value: [file] });
    field.dispatchEvent(new Event("change", { bubbles: true }));
    flush();
  };
  const type = (id: string, value: string) => {
    const field = host.querySelector<HTMLTextAreaElement>(`#${id}`)!;
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
  };
  const self = {
    host,
    text: () => host.textContent ?? "",
    button,
    choose,
    type,
    title: () => host.querySelector<HTMLTextAreaElement>("#song-track-title")?.value,
    press(name: string) {
      const target = button(name);
      if (!target) throw new Error(`No ${name} button in: ${host.textContent}`);
      target.click();
      flush();
    },
    /** Waits for the button to be usable, then presses it. */
    async tap(name: string) {
      await until(() => button(name) && !button(name)!.disabled, `${name} to be usable`);
      self.press(name);
    },
    async fill(title = "Fixture song") {
      await until(() => input("Upload audio"), "the form");
      choose("Upload audio", mp3("master"));
      await until(() => self.title(), "the title from the file");
      type("song-track-title", title);
      type("song-lyrics", "Fixture lyrics");
      choose("Upload instrumental", mp3("instrumental"));
      choose("Upload vocals", mp3("vocals"));
    },
    posted: () => host.querySelector("[data-posted-song]"),
    alert: () => host.querySelector('[role="alert"]')?.textContent ?? "",
    signIn(csrf: string) {
      setContext(hostContext(csrf));
      flush();
    },
    /** Leave the composer and come back to it in the same page. */
    async reopen() {
      self.press("Close composer");
      await until(() => !button("Close composer"), "the composer to close");
      setOpen(true);
      flush();
    },
    close: dispose,
  };
  return self;
}
