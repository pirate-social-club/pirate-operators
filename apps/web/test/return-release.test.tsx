// What the owner of a community that came back sees in Settings while Rewards is
// still off, with only HTTP stubbed. Ways this can fail: drawings are offered
// before the site can name the unfinished ones; the other work waits too; a
// page that was opened earlier hides why the server refused.
import { render } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import { ReturnRelease } from "../src/live/return-release.tsx";

const off = { held: ["payouts", "drawings"], drawings: [], rewardsOff: true };
const wait = "Wait until Rewards is on again.";
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});
const button = (name: string) =>
  [...document.querySelectorAll("button")].filter((found) => found.textContent?.trim() === name).at(-1);

function open(views: object[]) {
  const released: unknown[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input instanceof Request ? input.url : input).endsWith("/release"))
      return Response.json(views.length > 1 ? views.shift() : views[0]);
    released.push(JSON.parse(String(init?.body)));
    return Response.json({ error: "community_return_rewards_off" }, { status: 409 });
  });
  dispose = render(() => <ReturnRelease csrf="c" />, document.body.appendChild(document.createElement("div")));
  return released;
}

test("drawings wait for Rewards, payouts do not", async () => {
  open([off]);
  await vi.waitFor(() => expect(document.body.textContent).toContain(wait));
  expect(button("Start drawings")).toBeUndefined();
  expect(button("Start payouts")).toBeDefined();
});

test("a page from before says why drawings cannot start", async () => {
  const released = open([{ held: ["drawings"], drawings: [] }, off]);
  await vi.waitFor(() => expect(button("Start drawings")).toBeDefined());
  button("Start drawings")!.click();
  await vi.waitFor(() => expect(button("Not yet")).toBeDefined());
  button("Start drawings")!.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain(wait));
  expect(released).toEqual([{ work: "drawings", offerIds: [] }]);
  await vi.waitFor(() => expect(button("Not yet")).toBeUndefined());
  expect(button("Start drawings")).toBeUndefined();
});
