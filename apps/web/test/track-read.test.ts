import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { readTrack } from "../src/media/track-read.ts";

const headers = { "content-type": "audio/mpeg" };

test("the first byte budget includes the guard, headers and empty chunks", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const source of ["instrumental", { guideBytes: 1 }] as const) {
    const first = source === "instrumental" ? 25_000 : 30_000;
    let open!: (reply: Response) => void;
    let transfer!: AbortSignal;
    const pending = readTrack(source, new AbortController().signal, (signal) => {
      transfer = signal;
      return new Promise<Response>((resolve) => { open = resolve; });
    });
    t.mock.timers.tick(first - 1);
    open(new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array()); },
    }), { headers }));
    await setImmediate();
    assert.equal(transfer.aborted, false);
    t.mock.timers.tick(1);
    await assert.rejects(pending, { name: "TimeoutError" });
    assert.equal(transfer.aborted, true);
  }
});

test("a stuck guard cannot keep a transfer pending", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = readTrack("instrumental", new AbortController().signal, () => new Promise<Response>(() => {}));
  t.mock.timers.tick(25_000);
  await assert.rejects(pending, { name: "TimeoutError" });
});

for (const cause of ["stall", "cancel", "total"] as const) {
  test(`guide stops on ${cause} even when underlying cancellation never settles`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const parent = new AbortController();
    let stream!: ReadableStreamDefaultController<Uint8Array>, transfer!: AbortSignal;
    let cancelled = false;
    const pending = readTrack({ guideBytes: 32 }, parent.signal, async (signal) => {
      transfer = signal;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
          stream.enqueue(Uint8Array.of(1));
        },
        cancel() {
          cancelled = true;
          return new Promise<void>(() => {});
        },
      }), { headers });
    });
    await setImmediate();
    if (cause === "cancel") parent.abort();
    else {
      const interval = cause === "stall" ? 14_999 : 10_000;
      for (let i = 0; i < (cause === "stall" ? 1 : 11); i++) {
        t.mock.timers.tick(interval);
        stream.enqueue(cause === "stall" ? new Uint8Array() : Uint8Array.of(2));
        await setImmediate();
      }
      assert.equal(transfer.aborted, false);
      t.mock.timers.tick(cause === "stall" ? 1 : 10_000);
    }
    await assert.rejects(pending, { name: cause === "cancel" ? "AbortError" : "TimeoutError" });
    assert.equal(transfer.aborted, true);
    assert.equal(cancelled, true);
  });
}

test("an unadvertised stem may reach 25 MiB but the next byte cancels the body", async () => {
  const signal = new AbortController().signal;
  const chunk = new Uint8Array(1024 * 1024);
  let cancelled = false;
  function body(extra: boolean) {
    return new Response(new ReadableStream({
      start(controller) {
        for (let i = 0; i < 25; i++) controller.enqueue(chunk);
        if (extra) controller.enqueue(Uint8Array.of(1));
        else controller.close();
      },
      cancel() { cancelled = true; },
    }), { headers });
  }
  assert.equal((await readTrack("instrumental", signal, async () => body(false))).size, 26_214_400);
  await assert.rejects(readTrack("instrumental", signal, async () => body(true)), /size/);
  assert.equal(cancelled, true);
});

test("no partial or mislabeled instrumental, wrong guide length or lost refusal code", async () => {
  const signal = new AbortController().signal;
  for (const response of [
    new Response("x"), new Response("x", { status: 206, headers }),
    new Response("", { headers }),
    new Response("x", { headers: { ...headers, "content-length": "2" } }),
    new Response("x", { headers: { ...headers, "content-length": "26214401" } }),
  ]) await assert.rejects(readTrack("instrumental", signal, async () => response));
  for (const payload of ["x", "xxx"])
    await assert.rejects(readTrack({ guideBytes: 2 }, signal, async () => new Response(payload, { headers })));
  await assert.rejects(readTrack("instrumental", signal, async () =>
    Response.json({ error: "public_song_not_found" }, { status: 404 })),
  { status: 404, code: "public_song_not_found" });
});
