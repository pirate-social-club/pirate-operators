// The mounted review route over its real client, with only HTTP simulated.
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { DanceOperatorReview } from "../../../packages/dance/contracts.ts";
import { DanceOperatorQueueView } from "../src/dance/operator-queue.tsx";
import { createProductionDanceProducer } from "../src/dance/production.tsx";

const communityId = "0x" + "c".repeat(64);
const authorId = "0x" + "a".repeat(64);
const first = "0x" + "1".repeat(64);
const second = "0x" + "2".repeat(64);
const review = (id: string): DanceOperatorReview => ({
  version: "pirate.dance-operator-review/1",
  reviewId: id,
  revision: 1,
  communityId,
  songKey: "0x" + "d".repeat(64),
  songRevision: 1,
  audioSha256: "0x" + "e".repeat(64),
  reference: null,
  offerId: null,
  startSample: 0,
  durationSamples: 30 * 48_000,
  rubricText: "Do the whole dance.",
  mediaId: `00000000-0000-4000-8000-${id.slice(-12)}`,
  reviewDeadlineMs: Date.now() + 86_400_000,
  state: "awaiting_review",
});
const refuse = (status: number, error: string) => Response.json({ error }, { status });

const cleanups: Array<() => void> = [];
beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
});
afterEach(() => {
  cleanups.splice(0).forEach((stop) => stop());
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

interface Sent {
  readonly id: string;
  readonly commandId: string;
  readonly verdict: string;
  readonly init: RequestInit;
}
/** `answer` plays the server: it may store the decision, then still fail. */
function mount(
  answer: (sent: Sent, store: () => void) => Response | Promise<Response>,
  more: null | (() => Response) = null,
  reasons: Record<string, number> = {},
) {
  const open = new Map([first, second].map((id) => [id, review(id)]));
  const sent: Sent[] = [];
  const service = { readable: true, more };
  const producer = createProductionDanceProducer({
    session: {
      current: () => ({ communityId, generation: "g", csrf: "c", authorId }),
      subscribe: () => () => {},
    },
    maximumBytes: 50_000_000,
    profile: "private-v2",
    fetcher: (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const path = new URL(String(input), "https://community.example").pathname;
      if (path === "/api/profile/owner")
        return Response.json({
          schema: "pirate.community-profile-owner/1",
          communityId,
          accountId: "reviewer",
          profile: {
            schema: "pirate.community-profile/1",
            communityId, authorId, revision: 1, displayName: "Reviewer", bio: "",
            avatarRef: null, coverRef: null,
          },
          capabilities: { metadata: true, publicMedia: false, handles: false },
        });
      if (path === "/api/dance/queue" && String(input).includes("cursor="))
        return service.more!();
      if (path === "/api/dance/queue")
        return Response.json({
          version: "pirate.dance-operator-queue/1",
          items: [...open.values()],
          cursor: service.more ? "next" : null,
          skipped: { count: Object.keys(reasons).length, reasons },
        });
      const detail = /^\/api\/dance\/queue\/(.+)$/.exec(decodeURIComponent(path))?.[1];
      if (detail) {
        if (!service.readable) throw new TypeError("Failed to fetch");
        const item = open.get(detail);
        return item ? Response.json(item) : refuse(410, "dance_review_unavailable");
      }
      const id = /^\/api\/dance\/reviews\/(.+)\/verdict$/.exec(decodeURIComponent(path))?.[1];
      if (!id) return refuse(404, "not_found");
      const body = JSON.parse(String(init.body)) as { commandId: string; verdict: string };
      const request = { id, commandId: body.commandId, verdict: body.verdict, init };
      sent.push(request);
      return answer(request, () => open.delete(id));
    }) as typeof fetch,
  });
  const root = document.createElement("div");
  document.body.append(root);
  const stop = render(
    () => (
      <DanceOperatorQueueView
        producer={producer} onBack={vi.fn()} onSignIn={vi.fn()} onAccessLost={vi.fn()}
      />
    ),
    root,
  );
  let left = false;
  const leave = () => {
    if (left) return;
    left = true;
    stop();
    producer.dispose();
  };
  cleanups.push(leave);
  return { root, sent, service, leave };
}

const button = (root: HTMLElement, name: string) =>
  [...root.querySelectorAll("button")].find((item) => item.textContent?.trim() === name);
const rows = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>("[role=listitem], li")];
const openRow = async (root: HTMLElement) => {
  await vi.waitFor(() => expect(root.querySelector("li button")).not.toBeNull());
  root.querySelector<HTMLButtonElement>("li button:not(:disabled)")!.click();
  return vi.waitFor(() => {
    const video = root.querySelector<HTMLVideoElement>("[data-dance-operator-video]");
    expect(video).not.toBeNull();
    return video!;
  });
};
const choose = async (root: HTMLElement, name: "Pass" | "Not passed") => {
  await vi.waitFor(() => expect(button(root, name)?.disabled).toBe(false));
  button(root, name)!.click();
};
const judge = async (root: HTMLElement, name: "Pass" | "Not passed" = "Pass") => {
  (await openRow(root)).dispatchEvent(new Event("loadeddata"));
  await choose(root, name);
};
const goBack = (root: HTMLElement) =>
  root.querySelector<HTMLButtonElement>('button[aria-label="Back"]')!.click();
const receipt = (sent: Sent) =>
  Response.json({
    version: "pirate.dance/1",
    commandId: sent.commandId,
    reviewId: sent.id,
    revision: 2,
    state: "decision_pending",
    intentId: sent.commandId,
  });

test("a second Pass while the first one publishes is saved, not failed", async () => {
  let publish!: () => void;
  const publishing = new Promise<void>((resolve) => { publish = resolve; });
  const { root, sent } = mount(async (request, store) => {
    store();
    if (request.id === second) return refuse(409, "publication_operator_not_quiescent");
    await publishing;
    return receipt(request);
  });
  await judge(root);
  await vi.waitFor(() => expect(root.textContent).toContain("Saving… You can leave."));
  goBack(root);
  await vi.waitFor(() => expect(rows(root)).toHaveLength(2));
  // The one being saved is still listed, as a dance like any other.
  expect(root.textContent).not.toContain("Saving…");
  rows(root)[1]!.querySelector("button")!.click();
  const video = await vi.waitFor(() => {
    const element = root.querySelector("[data-dance-operator-video]");
    expect(element).not.toBeNull();
    return element!;
  });
  video.dispatchEvent(new Event("loadeddata"));
  await choose(root, "Pass");

  await vi.waitFor(() => expect(rows(root)).toHaveLength(1));
  expect(root.textContent).not.toContain("Couldn’t save");
  expect(sent.map((item) => item.id)).toEqual([first, second]);
  publish();
  await vi.waitFor(() => expect(root.textContent).toContain("Nothing to review"));
});

test("the same error before anything is stored asks for the choice again", async () => {
  const { root } = mount(() => refuse(503, "community_service_unavailable"));
  await judge(root);
  await vi.waitFor(() => expect(root.textContent).toContain("Couldn’t save. Choose again."));
  expect(button(root, "Pass")!.disabled).toBe(false);
});

test("an opposite choice is never sent while the first one may be stored", async () => {
  const { root, sent, service } = mount((_request, store) => {
    store();
    service.readable = false;
    throw new TypeError("Failed to fetch");
  });
  await judge(root);
  await vi.waitFor(() => expect(root.textContent).toContain("Couldn’t save"));
  await choose(root, "Not passed");
  await vi.waitFor(() => expect(button(root, "Pass")?.disabled).toBe(false));
  expect(sent).toHaveLength(1);

  service.readable = true;
  await choose(root, "Not passed");
  await vi.waitFor(() => expect(rows(root)).toHaveLength(1));
  expect(root.textContent).not.toContain("Already reviewed");
  expect(sent.map((item) => item.verdict)).toEqual(["pass"]);
});

test("an own dance that waits is explained, not called nothing", async () => {
  const { root } = mount((request, store) => {
    store();
    return receipt(request);
  }, null, { dance_self_review_forbidden: 1 });
  await vi.waitFor(() => expect(rows(root)).toHaveLength(2));
  expect(root.textContent).toContain("You can’t review your own dance");
  await judge(root);
  await vi.waitFor(() => expect(rows(root)).toHaveLength(1));
  await judge(root);
  await vi.waitFor(() => expect(root.textContent).toContain("Only your own dance is waiting"));
  expect(root.textContent).toContain("nobody else can");
  expect(root.textContent).not.toContain("Nothing to review");
});

test("someone else's earlier decision is not shown as ours", async () => {
  const { root } = mount((_request, store) => {
    store();
    return refuse(409, "dance_decision_already_pending");
  });
  await judge(root);
  await vi.waitFor(() => expect(root.textContent).toContain("Already reviewed"));
});

test("leaving the page while saving does not cancel the decision", async () => {
  const { root, sent, leave } = mount(() => new Promise(() => {}));
  await judge(root);
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  leave();
  expect(sent[0]!.init.signal?.aborted ?? false).toBe(false);
  expect(sent[0]!.init.keepalive).toBe(true);
});

test("Pass and Not passed wait for the recording, and a failed one can be retried", async () => {
  const { root } = mount(receipt);
  const video = await openRow(root);
  const off = () => [button(root, "Pass")!.disabled, button(root, "Not passed")!.disabled];
  expect(off()).toEqual([true, true]);
  video.dispatchEvent(new Event("loadeddata"));
  await vi.waitFor(() => expect(off()).toEqual([false, false]));
  video.dispatchEvent(new Event("error"));
  await vi.waitFor(() => expect(off()).toEqual([true, true]));
  expect(root.textContent).toContain("Couldn’t load the video.");

  const load = vi.mocked(HTMLMediaElement.prototype.load);
  load.mockClear();
  button(root, "Try again")!.click();
  expect(load).toHaveBeenCalledOnce();
  video.dispatchEvent(new Event("loadeddata"));
  await vi.waitFor(() => expect(off()).toEqual([false, false]));
  expect(root.textContent).not.toContain("Couldn’t load the video.");
});

test("a page that cannot be loaded says so, keeps the list, and is asked for again", async () => {
  const third = "0x" + "3".repeat(64);
  let down = true;
  const { root } = mount(receipt, () => {
    if (down) throw new TypeError("Failed to fetch");
    return Response.json({
      version: "pirate.dance-operator-queue/1",
      items: [review(third)], cursor: null, skipped: { count: 0, reasons: {} },
    });
  });
  await vi.waitFor(() => expect(button(root, "Load more")).toBeDefined());
  button(root, "Load more")!.click();
  await vi.waitFor(() => expect(root.textContent).toContain("Couldn’t load more."));
  expect(rows(root)).toHaveLength(2);
  down = false;
  button(root, "Try again")!.click();
  await vi.waitFor(() => expect(rows(root)).toHaveLength(3));
  expect(root.textContent).not.toContain("Couldn’t load more.");
});
