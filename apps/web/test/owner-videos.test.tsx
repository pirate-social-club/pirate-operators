import { createSignal } from "solid-js";
import { render } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import { OwnerVideos } from "../src/media/owner-videos.tsx";

function pendingResponse() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const video = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "Evening song",
  state: "ready",
  durationMs: 7000,
  createdAt: 1700000000000,
  readyAt: 1700000030000,
};
function page(cursor: string | null = null, item = video) {
  return Response.json({
    version: "pirate.community-media/1",
    items: [item],
    cursor,
  });
}
let dispose: () => void;
afterEach(() => {
  dispose();
  document.body.replaceChildren();
});
const button = (label: string) =>
  Array.from(document.querySelectorAll("button")).find(
    (node) => node.textContent?.trim() === label,
  );
async function click(label: string) {
  await vi.waitFor(() => expect(button(label)?.disabled).toBe(false));
  button(label)!.click();
}
function setup(transport: typeof fetch) {
  const [key, change] = createSignal("first-session");
  const withdrawn = vi.fn();
  dispose = render(
    () => (
      <OwnerVideos
        authorityKey={key()}
        accountId="member"
        csrf={key}
        transport={transport}
        onWithdrawn={withdrawn}
      />
    ),
    document.body,
  );
  return { change, withdrawn };
}

test("owner list loads on demand, cancels locally and confirms one same-origin withdrawal", async () => {
  const ack = pendingResponse();
  const http = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(page())
    .mockReturnValueOnce(ack.promise);
  const { withdrawn } = setup(http);
  expect(http).not.toHaveBeenCalled();
  await click("Your videos");
  await click("Withdraw");
  expect(document.body.textContent).toContain("Evening song");
  expect(document.body.textContent).toContain("copies");
  await click("Cancel");
  expect(http).toHaveBeenCalledTimes(1);
  expect(http.mock.calls[0][0]).toBe("/api/media");
  expect(http.mock.calls[0][1]?.credentials).toBe("same-origin");
  await click("Withdraw");
  const confirm = button("Confirm withdrawal")!;
  confirm.click();
  confirm.click();
  expect(http).toHaveBeenCalledTimes(2);
  const [url, init] = http.mock.calls[1];
  expect(url).toBe("/api/media/11111111-1111-4111-8111-111111111111");
  expect(init?.method).toBe("DELETE");
  expect(init?.credentials).toBe("same-origin");
  expect(new Headers(init?.headers).get("x-csrf-token")).toBe("first-session");
  ack.resolve(
    Response.json({
      id: "11111111-1111-4111-8111-111111111111",
      purpose: "public-feed",
      state: "withdrawn",
    }),
  );
  await vi.waitFor(() => expect(withdrawn).toHaveBeenCalledTimes(1));
  expect(document.querySelector("[data-owner-video]")).toBeNull();
});

test("a video that waits for its turn says so", async () => {
  const waiting = { ...video, state: "processing", readyAt: null, waiting: true } as unknown as typeof video;
  setup(vi.fn<typeof fetch>().mockResolvedValueOnce(page(null, waiting)));
  await click("Your videos");
  await vi.waitFor(() => expect(document.querySelector("[data-owner-video]")?.textContent).toContain("Waiting for its turn"));
  expect(document.body.textContent).not.toContain("In progress");
});

test("failed or mismatched acknowledgement leaves the video visible", async () => {
  const http = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(page())
    .mockRejectedValueOnce(new Error("transport detail"))
    .mockResolvedValueOnce(
      Response.json({
        id: "other",
        purpose: "public-feed",
        state: "withdrawn",
      }),
    );
  const { withdrawn } = setup(http);
  await click("Your videos");
  await click("Withdraw");
  for (let i = 0; i < 2; i++) {
    await click("Confirm withdrawal");
    await vi.waitFor(() =>
      expect(button("Confirm withdrawal")?.disabled).toBe(false),
    );
    expect(document.querySelector('[role="alert"]')).toBeTruthy();
    expect(document.body.textContent).not.toContain("transport detail");
    expect(document.body.textContent).toContain("Evening song");
  }
  expect(withdrawn).not.toHaveBeenCalled();
});

test("an account switch aborts paging and discards both old rows and late responses", async () => {
  const delayed = pendingResponse();
  const http = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(page("a+/="))
    .mockReturnValueOnce(delayed.promise);
  const { change } = setup(http);
  await click("Your videos");
  await click("Load more");
  expect(http.mock.calls[1][0]).toBe("/api/media?cursor=a%2B%2F%3D");
  change("second-session");
  await vi.waitFor(() =>
    expect(http.mock.calls[1][1]?.signal?.aborted).toBe(true),
  );
  delayed.resolve(
    page(null, { ...video, id: "22222222-2222-4222-8222-222222222222" }),
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(document.body.textContent).not.toContain("Evening song");
  expect(http).toHaveBeenCalledTimes(2);
});

test("a repeated cursor does not append duplicate rows and the next read can recover", async () => {
  const http = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(page("next"))
    .mockResolvedValueOnce(page("next"))
    .mockResolvedValueOnce(
      page(null, { ...video, id: "22222222-2222-4222-8222-222222222222" }),
    );
  setup(http);
  await click("Your videos");
  await click("Load more");
  await vi.waitFor(() =>
    expect(document.querySelector('[role="alert"]')).toBeTruthy(),
  );
  expect(document.querySelectorAll("[data-owner-video]")).toHaveLength(1);
  await click("Load more");
  await vi.waitFor(() =>
    expect(document.querySelectorAll("[data-owner-video]")).toHaveLength(2),
  );
  expect(button("Load more")).toBeUndefined();
});

test("a completed withdrawal for a previous account cannot update the new session", async () => {
  const ack = pendingResponse();
  const http = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(page())
    .mockReturnValueOnce(ack.promise);
  const { change, withdrawn } = setup(http);
  await click("Your videos");
  await click("Withdraw");
  await click("Confirm withdrawal");
  change("other-session");
  await vi.waitFor(() =>
    expect(http.mock.calls[1][1]?.signal?.aborted).toBe(true),
  );
  ack.resolve(
    Response.json({ id: video.id, purpose: "public-feed", state: "withdrawn" }),
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(withdrawn).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain("Evening song");
});
