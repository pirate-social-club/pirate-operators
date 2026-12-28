// A comment refused for frequency was not saved. The page must say to wait, keep
// the words, and never give an unconfirmed earlier send a second identity.
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import type { CommunitySessionView, PublicSongView } from "../src/api-contract.ts";
import { CommunityPages } from "../src/shell/community-pages.tsx";

const communityId = "0x" + "1".repeat(64);
const authorId = "0x" + "3".repeat(64);
const wait = "Too many comments right now. Wait a while, then send again.";
const unsaved = "Couldn’t save this change.";
const unconfirmed = "Couldn’t confirm your change.";
const tooFast = () => Response.json({ error: "song_comments_too_fast" }, { status: 429 });
const saved = (command: { requestId: string }) =>
  Response.json({ requestId: command.requestId, targetId: "9".repeat(64) });

type Sent = { requestId: string; body: string; parentId: string | null };
let dispose = () => {};
let songs = 200;
afterEach(() => {
  dispose();
  sessionStorage.clear();
  history.replaceState(null, "", location.pathname);
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

// Each answer handles one POST, in order. A guest of the community becomes verified once a scan was made.
function open(answers: ((command: Sent) => Response)[], options: { scan?: boolean; readable?: () => boolean } = {}) {
  const postId = "0x" + (songs++).toString(16).padStart(64, "0");
  const writes: Sent[] = [], scans: unknown[] = [];
  vi.stubGlobal("fetch", async (_input: string, request: RequestInit = {}) => {
    if (request.method === "POST") {
      const command = JSON.parse(String(request.body)) as Sent;
      writes.push(command);
      return answers[writes.length - 1]!(command);
    }
    if (options.readable?.() === false) return Response.json({}, { status: 500 });
    return Response.json({
      communityId, postId, viewer: { authorId, access: options.scan && !scans.length ? "verify" : "verified" },
      score: 0, viewerVote: null, voteVersion: 0, comments: [], commentCount: 0, nextCursor: null,
    });
  });
  const verify = async (scope: { command?: unknown }) => { scans.push(scope.command); return true; };
  const song = {
    manifest: { schema: "pirate.community-post/3", postId, authorId, title: "Fixture song",
      language: "en", rating: "general", media: [] },
    audioUrl: "/fixture.wav", postUrl: "/#song-" + postId,
  } as unknown as PublicSongView;
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => (
    <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
      feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
      study karaoke publisher={false} canSignIn rewards={false} offers={null}
      session={{ authorId, csrf: "fixture", communityId } as CommunitySessionView}
      integrations={options.scan ? { version: 1, verifySongEngagement: verify } : undefined}
      context={() => { throw new Error("unexpected feature"); }}
      onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
  ), host);
  return { writes, scans };
}

const input = () => document.querySelector<HTMLInputElement>('input[aria-label="Add a comment"]');
const page = () => document.body.textContent;
const alerts = () => [...document.querySelectorAll('[role="alert"]')].map(item => item.textContent.trim());
const stored = () => Object.keys(sessionStorage).filter(key => key.startsWith("pirate.comment.v1."));
async function write(value: string) {
  await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
  input()!.value = value;
  input()!.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
}
async function send(label = "Send comment") {
  const button = () => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  await vi.waitFor(() => expect(button()?.disabled).toBe(false));
  button()!.click();
}

test("a refused comment stays editable and asks for the same verification until its words change", async () => {
  const { writes, scans } = open([tooFast, tooFast, saved, saved], { scan: true });
  await write("First words");
  await send();
  await vi.waitFor(() => expect(alerts()).toContain(wait));
  await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
  expect(input()!.value).toBe("First words");
  expect(page()).not.toContain(unsaved);
  expect(page()).not.toContain(unconfirmed);
  expect(stored()).toEqual([]);

  // The server holds a finished scan for this exact command, so it must not change.
  await send();
  await vi.waitFor(() => expect(writes).toHaveLength(2));
  await vi.waitFor(() => expect(alerts()).toContain(wait));
  expect(writes[1]).toEqual(writes[0]);
  expect(scans).toEqual([writes[0], writes[0]]);

  await write("Other words");
  await send();
  await vi.waitFor(() => expect(input()?.value).toBe(""));
  expect(writes[2]).toMatchObject({ body: "Other words" });
  expect(writes[2]!.requestId).not.toBe(writes[0]!.requestId);
  expect(page()).not.toContain(wait);

  // An accepted comment ends the wait. The first words are then a new comment.
  await write("First words");
  await send();
  await vi.waitFor(() => expect(writes).toHaveLength(4));
  expect(writes[3]!.requestId).not.toBe(writes[0]!.requestId);
});

test("an unconfirmed comment keeps its words and identity through a refused retry", async () => {
  const { writes } = open([() => { throw new Error("lost answer"); }, tooFast, saved]);
  await write("Perhaps saved");
  await send();
  await send("Send comment again");
  await vi.waitFor(() => expect(alerts()).toContain(wait));
  await vi.waitFor(() => expect(alerts()).toContain(unconfirmed));
  expect(input()!.value).toBe("Perhaps saved");
  expect(input()!.readOnly).toBe(true);
  expect(stored()).toHaveLength(1);

  await send("Send comment again");
  await vi.waitFor(() => expect(input()?.value).toBe(""));
  await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
  expect(writes[1]).toEqual(writes[0]);
  expect(writes[2]).toEqual(writes[0]);
  expect(page()).not.toContain(wait);
  expect(stored()).toEqual([]);
});

test("the wait is told in Arabic and survives a failed refresh", async () => {
  history.replaceState(null, "", "?lang=ar");
  let readable = true;
  open([() => { readable = false; return tooFast(); }], { readable: () => readable });
  await write("كلمات");
  await send();
  const message = () => [...document.querySelectorAll('[lang="ar"][dir="rtl"]')]
    .find(item => item.textContent === "التعليقات كثيرة الآن. انتظر بعض الوقت ثم أعد الإرسال.");
  const retry = () => [...document.querySelectorAll("button")].find(item => item.textContent.trim() === "Retry comments");
  await vi.waitFor(() => expect(retry()?.disabled).toBe(false));
  expect(input()).toBeNull();
  expect(message()).toBeTruthy();
  readable = true;
  retry()!.click();
  await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
  expect(input()!.value).toBe("كلمات");
  expect(message()).toBeTruthy();
});

test.each([
  ["no code", () => new Response(null, { status: 429 })],
  ["another code", () => Response.json({ error: "too_many_requests" }, { status: 429 })],
])("a 429 with %s says nothing about comment frequency", async (_name, answer) => {
  open([answer]);
  await write("Kept words");
  await send();
  await vi.waitFor(() => expect(page()).toContain(unsaved));
  expect(page()).not.toContain(wait);
  expect(input()!.value).toBe("Kept words");
});
