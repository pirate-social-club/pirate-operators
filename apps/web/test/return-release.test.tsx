// What the owner of a community that came back sees in Settings while Rewards is
// still off, with only HTTP stubbed. Ways this can fail: drawings are offered
// before the site can name the unfinished ones; the other work waits too; a
// page that was opened earlier hides why the server refused; the owner is not told
// who paid for a Live that the lost writer took with it; the site lost the record
// of what is on hold, and Settings shows nothing, a passing fault or a start; the
// owner opens comments without reading what shows again, and as of when.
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
  history.replaceState(null, "", "/");
  document.body.replaceChildren();
});
const button = (name: string) =>
  [...document.querySelectorAll("button")].filter((found) => found.textContent?.trim() === name).at(-1);

function open(views: object[], replies: Response[] = []) {
  const released: unknown[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input instanceof Request ? input.url : input).endsWith("/release")) {
      const view = views.length > 1 ? views.shift()! : views[0]!;
      return view instanceof Response ? view.clone() : Response.json(view);
    }
    released.push(JSON.parse(String(init?.body)));
    return replies.shift() ?? Response.json({ error: "community_return_rewards_off" }, { status: 409 });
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

const refusal = (error: string, status: number) => Response.json({ error }, { status });
const lost = "the record of what is on hold is missing or doesn’t match";

test("a lost record of what is on hold is named, and nothing can be started", async () => {
  open([refusal("community_return_hold_unconfirmed", 409), { held: ["payouts"], drawings: [] }]);
  await vi.waitFor(() => expect(document.body.textContent).toContain(lost));
  expect(document.body.textContent).toContain("Broadcasts, comments, prize payouts and drawings stay on hold.");
  expect(document.body.textContent).not.toContain("Couldn’t check what is on hold.");
  for (const work of ["broadcasts", "comments", "payouts", "drawings"]) expect(button("Start " + work)).toBeUndefined();
  // The record is back.
  button("Check again")!.click();
  await vi.waitFor(() => expect(button("Start payouts")).toBeDefined());
  expect(document.body.textContent).not.toContain(lost);
});

test("a page from before takes its start buttons away when the record is lost", async () => {
  const gone = refusal("community_return_hold_unconfirmed", 409);
  const released = open([{ held: ["payouts"], drawings: [] }, gone], [gone.clone()]);
  await vi.waitFor(() => expect(button("Start payouts")).toBeDefined());
  button("Start payouts")!.click();
  await vi.waitFor(() => expect(button("Not yet")).toBeDefined());
  button("Start payouts")!.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain(lost));
  await vi.waitFor(() => expect(button("Not yet")).toBeUndefined());
  expect(button("Start payouts")).toBeUndefined();
  expect(released).toEqual([{ work: "payouts" }]);
});

test("a failed read is not called a lost record", async () => {
  open([refusal("community_return_unread", 503)]);
  await vi.waitFor(() => expect(document.body.textContent).toContain("Couldn’t check what is on hold."));
  expect(document.body.textContent).not.toContain(lost);
});

test("the lost record is named in Arabic", async () => {
  history.replaceState(null, "", "/?lang=ar");
  open([refusal("community_return_hold_unconfirmed", 409)]);
  await vi.waitFor(() => expect(document.querySelector('[lang="ar"][dir="rtl"]')?.textContent).toContain("مفقود"));
});

test("the owner reads which paid Live was lost with its writer", async () => {
  const payer = "0x" + "ab".repeat(20);
  const purchase = "0x" + "1".repeat(64), reservation = "2".repeat(64);
  open([{ held: ["broadcasts"], drawings: [], lostLives: [
    { payer, paid: true, orderRef: purchase }, { payer, paid: false, orderRef: reservation },
  ] }]);
  await vi.waitFor(() => expect(document.body.textContent).toContain(`A Live that ${payer} paid for can’t start any more.`));
  expect(document.body.textContent).toContain(purchase);
  expect(document.body.textContent).toContain(reservation);
  expect(document.body.textContent).toContain("ask nobody to pay again");
  expect(document.body.textContent).toContain(`A Live that ${payer} reserved`);
  expect(document.body.textContent).toContain("earlier returns");
  expect(document.body.textContent).toContain("Don’t ask anyone to pay again.");
});

test("a later receipt stays beside the reservation without resolving storage use", async () => {
  const orderRef = "2".repeat(64), lateTx = "0x" + "6".repeat(64);
  open([{ held: [], drawings: [], lostLives: [{ payer: "0x" + "ab".repeat(20), paid: false, orderRef, lateTx }] }]);
  await vi.waitFor(() => expect(document.body.textContent).toContain(orderRef));
  const order = document.querySelector('[aria-label="Live orders"]');
  expect(order?.textContent).toContain(`Reservation ${orderRef}`);
  expect(order?.textContent).toContain(`Payment recorded later ${lateTx}`);
  expect(order?.textContent).toContain("The copy can’t show whether this storage was used.");
  expect(order?.textContent).not.toContain("Publication was confirmed.");
});

test("Arabic Live notices keep the full order and payer left to right after release", async () => {
  history.replaceState(null, "", "/?lang=ar");
  const payer = "0x" + "ab".repeat(20), orderRef = "cd".repeat(32);
  const lateTx = "0x" + "6".repeat(64);
  open([{ held: [], drawings: [], lostLives: [
    { payer, paid: false, orderRef }, { payer, paid: false, orderRef: "ab".repeat(32), lateTx },
  ] }]);
  await vi.waitFor(() => expect(document.body.textContent).toContain("لا تطلب من أحد الدفع مرة أخرى"));
  const orders = document.querySelector('[lang="ar"][dir="rtl"]');
  expect(orders?.textContent).toContain("لا تؤكد النسخة");
  const values = [...orders!.querySelectorAll('[dir="ltr"]')].map(node => node.textContent);
  expect(values).toEqual(expect.arrayContaining([payer, orderRef, lateTx]));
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

test("a failed drawing release keeps the control and late receipt until a successful retry", async () => {
  const orderRef = "0x" + "6".repeat(64);
  const view = { held: ["broadcasts", "payouts", "drawings"], drawings: [],
    lostLives: [{ payer: "0x" + "ab".repeat(20), paid: true, orderRef }] };
  const released = open([view], [
    Response.json({ error: "community_service_unavailable" }, { status: 503 }),
    Response.json({ ...view, held: ["broadcasts", "payouts"] }),
  ]);
  await vi.waitFor(() => expect(button("Start drawings")).toBeDefined());
  button("Start drawings")!.click();
  await vi.waitFor(() => expect(button("Not yet")).toBeDefined());
  button("Start drawings")!.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("That didn’t work. Try again."));
  expect(document.body.textContent).toContain(orderRef);
  expect(button("Start drawings")?.disabled).toBe(false);
  button("Start drawings")!.click();
  await vi.waitFor(() => expect(button("Start drawings")).toBeUndefined());
  expect(button("Start broadcasts")).toBeDefined();
  expect(button("Start payouts")).toBeDefined();
  expect(document.body.textContent).toContain(orderRef);
  expect(released).toEqual([{ work: "drawings", offerIds: [] }, { work: "drawings", offerIds: [] }]);
});

test("before opening broadcasts the owner sees that the copy can omit later orders even with no notices", async () => {
  open([{ held: ["broadcasts"], drawings: [] }]);
  await vi.waitFor(() => expect(button("Start broadcasts")).toBeDefined());
  expect(document.body.textContent).toContain("Live orders placed after this copy may be missing.");
  button("Start broadcasts")!.click();
  await vi.waitFor(() => expect(button("Not yet")).toBeDefined());
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Don’t ask anyone to pay again.");
});

test("the return review distinguishes spent storage from an uncertain start on the same writer", async () => {
  const payer = "0x" + "ab".repeat(20);
  open([{ held: [], drawings: [], lostLives: [
    { payer, paid: true, orderRef: "0x" + "1".repeat(64), spent: true },
    { payer, paid: true, orderRef: "0x" + "2".repeat(64) },
  ] }]);
  await vi.waitFor(() => expect(document.body.textContent).toContain("Publication was confirmed."));
  expect(document.body.textContent).toContain("The copy can’t show whether this storage was used.");
  expect(document.body.textContent).not.toContain("storage belonged to the old server");
});

test("before opening comments the owner reads the time of the copy and what shows again", async () => {
  const copiedAt = "2026-12-28T03:00:00.000Z", dialog = () => document.querySelector('[role="dialog"]')?.textContent;
  const released = open([{ held: ["comments"], drawings: [], copiedAt }], [Response.json({ held: [], drawings: [] })]);
  await vi.waitFor(() => expect(button("Start comments")).toBeDefined());
  button("Start comments")!.click();
  await vi.waitFor(() => expect(dialog()).toContain(
    `Comments and votes come back as they were at the last copy (${new Date(copiedAt).toLocaleString()}).`));
  expect(dialog()).toContain("Anything deleted or anyone blocked after that shows again. Check this first.");
  expect(dialog()).toContain("Until you start them, only you see the comments, and you can remove them and block people.");
  expect(released).toEqual([]);
  button("Start comments")!.click();
  await vi.waitFor(() => expect(button("Start comments")).toBeUndefined());
  expect(released).toEqual([{ work: "comments" }]);
});

test("a copy that does not name its time still gives the warning, also in Arabic", async () => {
  open([{ held: ["comments"], drawings: [] }]);
  await vi.waitFor(() => expect(button("Start comments")).toBeDefined());
  button("Start comments")!.click();
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent)
    .toContain("Comments and votes come back as they were at the last copy. Anything deleted"));
  dispose?.();
  document.body.replaceChildren();
  history.replaceState(null, "", "/?lang=ar");
  open([{ held: ["comments"], drawings: [] }]);
  await vi.waitFor(() => expect(button("Start comments")).toBeDefined());
  button("Start comments")!.click();
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"] [lang="ar"][dir="rtl"]')?.textContent).toContain("التعليقات"));
});
