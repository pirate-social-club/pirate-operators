import { flush } from "solid-js";
import { expect, test, vi } from "vitest";
import { ProviderSetup } from "../../community-wizard/src/setup/provider-setup.tsx";
import { Management } from "../src/shell/management/provider-management-fixture.tsx";
import { key, item, lesson, songPage } from "./trivia-song-actions.tsx";
import { integrationFixture } from "./trivia-integration-fixture.ts";
import { savedReadiness } from "./trivia-readiness.ts";
import { setup, cleanup, mount, dialog, click, enter, row, wait, see, connected, limitIs, genius, router, choose } from "./trivia-screen-actions.ts";

async function configured(limit = "0.72") {
  const service = await setup();
  const settings = savedReadiness(service);
  const song = integrationFixture(settings);
  cleanup.push(async () => { await settings.drain(); song.close(); });
  const close = mount(() => <ProviderSetup providers={settings.ports} onBack={vi.fn()} />);
  expect(song.composer.triviaReady()).toBe(false);
  await row("Genius");
  await genius();
  expect(song.composer.triviaReady()).toBe(false);
  await click("Back");
  await row("OpenRouter");
  await router();
  await choose();
  await enter(limit, "input[inputmode=decimal]");
  await click("Save");
  await connected();
  close();
  expect(song.composer.triviaReady()).toBe(true);
  expect(song.source.requests).toEqual([]);
  expect(song.source.stages).toEqual([]);
  const publish = async () => {
    expect((await song.postSong()).view.status).toBe("published");
    await wait(() => expect(song.receipts).toHaveLength(1));
    return song.receipts[0];
  };
  const manage = (name: "genius" | "openrouter") =>
    mount(() => <Management providers={settings.ports} start={name} />);
  async function disconnect(name: "genius" | "openrouter") {
    const leave = manage(name);
    await click("Disconnect");
    await wait(() => expect(dialog()?.textContent).toContain(name === "genius" ? "Disconnect Genius?" : "Disconnect OpenRouter?"));
    await click("Disconnect");
    await wait(() => expect(dialog()).toBeNull());
    await see(name === "genius" ? "Client access token" : "OpenRouter key");
    leave();
    expect(song.composer.triviaReady()).toBe(false);
  }
  async function restart() {
    await settings.reopen();
    song.restart();
    song.reopenComposer();
    await song.composer.reconcile();
    flush();
  }
  return { song, settings, publish, manage, disconnect, restart };
}

test("saved setup survives reopen and sends an accepted post to ungraded Study even after disconnect", async () => {
  const { song, restart, publish, disconnect } = await configured();
  const id = await publish();
  await restart();
  expect(song.events).toHaveLength(1);
  expect(song.source.requests).toEqual([]);
  expect(song.store.status(song.post).state).toBe("running");
  await song.run(id);
  expect(song.store.status(song.post)).toMatchObject({ state: "added", count: 2 });
  expect(song.store.reserved()).toBe(34);
  expect(song.source.stages).toEqual(["write", "verify", "verify"]);
  const postId = song.post.postId;
  const question = song.study(postId)!.questions[0];
  await disconnect("openrouter");
  await restart();
  expect(song.composer.triviaReady()).toBe(false);
  expect(song.study(postId)!.questions[0]).toEqual(question);
  await lesson(song, postId, "correct");
  expect(song.source.stages).toHaveLength(3);
});

async function submitAdd(song: ReturnType<typeof integrationFixture>) {
  const before = song.jobCount();
  const owner = await songPage(song, true);
  await owner.menu();
  key(item("Add trivia")!);
  const dialog = () => document.querySelector('[role="dialog"]');
  await wait(() => expect(dialog()?.textContent).toContain("Genius.com URL"));
  const url = dialog()!.querySelector("input")!;
  const generate = dialog()!.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  expect(generate.disabled).toBe(true);
  url.value = song.source.link;
  url.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  await wait(() => expect(generate.disabled).toBe(false));
  expect(song.jobCount()).toBe(before);
  generate.click();
  await wait(() => expect(dialog()).toBeNull());
  return owner;
}

test("only an owner submission adds a quiz and a refresh under the saved policy", async () => {
  const { song, disconnect, restart } = await configured();
  expect((await song.postSong("")).view.status).toBe("published");
  await wait(() => expect(song.post.postId).toBeTruthy());
  expect(song.events).toEqual([]);
  const owner = await submitAdd(song);
  await owner.pending();
  const [add] = song.store.queued();
  expect(song.store.reserved()).toBe(0);
  owner.close();
  await restart();
  await song.run(add);
  expect(song.store.reserved()).toBe(34);
  const page = await songPage(song, true);
  await page.menu();
  key(item("Refresh trivia")!);
  await wait(() => expect(song.store.queued()).toHaveLength(1));
  const [refresh] = song.store.queued();
  expect(refresh).not.toBe(add);
  await song.run(refresh);
  await wait(() => expect(page.node.textContent).toContain("No new annotations"));
  expect(song.store.reserved()).toBe(34);
  page.close();
  await disconnect("genius");
  const blocked = await songPage(song, true);
  await blocked.menu();
  key(item("Refresh trivia")!);
  flush();
  await wait(() => expect(document.querySelector('[role="menu"]')).toBeNull());
  expect(song.jobCount()).toBe(2);
  expect(song.store.queued()).toEqual([]);
  expect(song.source.stages).toHaveLength(3);
  blocked.close();
  await lesson(song, song.post.postId, "skip");
});

test("saved settings give the publisher no owner action and fence a manual Add on disconnect", async () => {
  const { song, disconnect, restart } = await configured();
  expect((await song.postSong("")).view.status).toBe("published");
  await wait(() => expect(song.post.postId).toBeTruthy());
  const publisher = await songPage(song, false);
  await publisher.menu();
  expect(publisher.lookup).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toMatch(/Add trivia|Refresh trivia/);
  publisher.close();

  const owner = await submitAdd(song);
  const [id] = song.store.queued();
  expect(song.jobCount()).toBe(1);
  owner.close();
  await disconnect("openrouter");
  await restart();
  await expect(song.run(id)).rejects.toThrow();
  expect(song.store.phase(id)).toBe("failed");
  const manual = vi.spyOn(song.store, "manual");
  const refused = await submitAdd(song);
  expect(manual).toHaveBeenCalledOnce();
  manual.mockRestore();
  refused.close();
  expect(song.jobCount()).toBe(1);
  expect(song.store.queued()).toEqual([]);
  expect(song.store.reserved()).toBe(0);
  expect(song.source.requests).toEqual([]);
  expect(song.source.stages).toEqual([]);
});

test("one saved daily limit covers distinct posts and a restart without double reservation", async () => {
  const { song, publish, manage, restart } = await configured("1.44");
  const first = await publish();
  await song.run(first);
  const next = (index: number) => {
    const post = { ...song.post, postId: "other-" + index, submissionId: "upload-" + index, postRevision: "revision-" + index };
    song.store.register(post);
    return { post, id: song.store.published(post, song.source.link) };
  };
  const second = next(2);
  expect(song.store.status(second.post).state).toBe("running");
  expect(song.store.status(song.post).state).toBe("added");
  await song.run(second.id);
  expect(song.store.reserved()).toBe(68);
  const previous = next(3);
  const close = manage("openrouter");
  await click("Refresh");
  await enter("0.72", "input[inputmode=decimal]");
  await click("Save");
  await connected();
  await limitIs("0.72");
  close();
  await expect(song.run(previous.id)).rejects.toThrow();
  expect(song.store.phase(previous.id)).toBe("failed");
  const last = next(4);
  await expect(song.run(last.id)).rejects.toThrow();
  expect(song.store.phase(last.id)).toBe("failed");
  expect(song.store.reserved()).toBe(68);
  await restart();
  expect(song.deliver(song.events[0])).toBe(first);
  await song.run(first);
  expect(song.source.stages).toHaveLength(6);
  expect(song.store.reserved()).toBe(68);
});

test.each(["genius", "openrouter"] as const)("queued work cannot switch to a replacement %s credential", async name => {
  const { song, manage, restart, publish } = await configured();
  const id = await publish();
  const close = manage(name);
  if (name === "genius") {
    await click("Replace");
    await genius("fixture-new-token");
  } else {
    await click("Replace");
    await router("fixture-new-key");
    await choose();
    await enter("0.72", "input[inputmode=decimal]");
    await click("Save");
    await connected();
  }
  close();
  await restart();
  expect(song.composer.triviaReady()).toBe(true);
  expect(song.deliver(song.events[0])).toBe(id);
  await expect(song.run(id)).rejects.toThrow();
  expect(song.store.phase(id)).toBe("failed");
  expect(song.source.requests).toEqual([]);
  expect(song.store.reserved()).toBe(0);
});

test("a changed connection during the last verifier fences the result and keeps the reservation", async () => {
  const { song, manage, restart, publish } = await configured();
  const id = await publish();
  const complete = song.source.host.complete;
  const held = gate();
  song.source.host.complete = async request => {
    const answer = await complete(request);
    if (song.source.stages.length === 3) await held.promise;
    return answer;
  };
  const task = song.run(id);
  try {
    await wait(() => expect(song.source.stages).toHaveLength(3));
    const close = manage("genius");
    await click("Replace");
    await genius("fixture-new-token");
    close();
    expect(song.composer.triviaReady()).toBe(true);
  } finally { held.release(); }
  await expect(task).rejects.toThrow();
  await restart();
  expect(song.store.phase(id)).toBe("uncertain");
  expect(song.store.reserved()).toBe(34);
  expect(song.study(song.post.postId)).toBeUndefined();
  await song.run(id);
  expect(song.source.stages).toHaveLength(3);
});

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

test("a disconnect wins over a delayed publication read and never blocks the song", async () => {
  const { song, settings, disconnect, restart } = await configured();
  const held = gate();
  settings.holdNextRead(held.promise);
  try {
    expect((await song.postSong()).view.status).toBe("published");
    await wait(() => expect(song.events).toHaveLength(1));
    await disconnect("genius");
  } finally { held.release(); }
  await settings.drain();
  await restart();
  expect(song.composer.triviaReady()).toBe(false);
  expect(song.server.publishes()).toBe(1);
  expect(song.jobCount()).toBe(0);
  expect(song.source.requests).toEqual([]);
});

test("unavailable or changed policy closes readiness and an explicit wake consumes the refusal", async () => {
  const { song, settings, publish } = await configured();
  const id = await publish();
  for (const state of [{ balance: 71 }, { balance: null, allowance: null }, { models: false },
    { price: 73 }, { question: 23 }, { offline: true }, { unavailable: true }, { custody: false }, { allowance: 71 }]) {
    await settings.change(state);
    expect(song.composer.triviaReady()).toBe(false);
    await settings.change({ balance: 100, allowance: 620, models: true, price: 72, question: 22, offline: false, unavailable: false, custody: true });
    expect(song.composer.triviaReady()).toBe(true);
  }
  await settings.change({ unavailable: true });
  await expect(song.run(id)).rejects.toThrow();
  expect(song.store.phase(id)).toBe("failed");
  expect(song.store.reserved()).toBe(0);
  expect(song.source.requests).toEqual([]);
  expect(song.source.stages).toEqual([]);
});


test("readback after refusal, a lost receipt and an inconclusive edit never silently changes a pending replacement", async () => {
  const { song, settings, manage } = await configured();
  const close = manage("openrouter");
  await click("Replace");
  await router("fixture-new-key");
  await choose();
  await settings.sync();
  expect(song.composer.triviaReady()).toBe(true);
  await settings.change({ balance: 99 });
  await click("Save");
  await see("Review");
  expect(song.composer.triviaReady()).toBe(true);
  await click("Keep the saved key");
  await connected();
  await settings.change({ balance: 100, loseReply: true });
  await click("Refresh");
  await enter("1.50", "input[inputmode=decimal]");
  await click("Save");
  await connected();
  await limitIs("1.50");
  expect(settings.policy().dailyCents).toBe(150);
  await settings.change({ drop: true });
  await click("Refresh");
  await enter("2.00", "input[inputmode=decimal]");
  await click("Save");
  await see("Change unconfirmed");
  expect(song.composer.triviaReady()).toBe(false);
  close();
  await settings.sync();
  expect(song.composer.triviaReady()).toBe(true);
  expect(settings.policy().dailyCents).toBe(150);
  expect(song.source.stages).toEqual([]);
});

test("an alternate model may be saved but never substitutes for the simulated generation model", async () => {
  const { song, settings, manage, publish } = await configured();
  const id = await publish();
  await settings.change({ alternative: true });
  const close = manage("openrouter");
  await click("Refresh");
  await click("Model, Studio low");
  await row("Studio alternate");
  await enter("1.00", "input[inputmode=decimal]");
  await click("Save");
  await connected();
  await see("Studio alternate");
  close();
  expect(song.composer.triviaReady()).toBe(false);
  await expect(song.run(id)).rejects.toThrow();
  expect(song.store.phase(id)).toBe("failed");
  expect(song.source.requests).toEqual([]);
  expect(song.store.reserved()).toBe(0);
});

test("disconnect while reading rejects before the first simulated completion", async () => {
  const { song, publish, disconnect } = await configured();
  const id = await publish();
  const held = gate();
  const send = song.source.host.provider.send;
  song.source.host.provider.send = async request => {
    const value = await send(request);
    await held.promise;
    return value;
  };
  const task = song.run(id);
  try {
    await wait(() => expect(song.source.requests.length).toBeGreaterThan(0));
    await disconnect("genius");
  } finally { held.release(); }
  await expect(task).rejects.toThrow();
  expect(song.store.phase(id)).toBe("failed");
  expect(song.store.reserved()).toBe(0);
  expect(song.source.stages).toEqual([]);
});

test("a disconnect before the post reply suppresses handover without losing publication", async () => {
  const { song, disconnect, restart } = await configured();
  const release = song.server.hold("seal");
  const posted = song.postSong();
  try {
    await wait(() => expect(song.server.publishes()).toBe(1));
    await disconnect("genius");
  } finally { release(); }
  expect((await posted).view.status).toBe("published");
  await restart();
  expect(song.events).toEqual([]);
  expect(song.jobCount()).toBe(0);
  expect(song.source.requests).toEqual([]);
});

test("a queued job stays retired after disconnect and reconnect with the same token", async () => {
  const { song, publish, disconnect, manage, restart } = await configured();
  const id = await publish();
  await disconnect("genius");
  const close = manage("genius");
  await genius();
  close();
  await restart();
  expect(song.composer.triviaReady()).toBe(true);
  await expect(song.run(id)).rejects.toThrow();
  expect(song.store.phase(id)).toBe("failed");
  expect(song.store.reserved()).toBe(0);
  expect(song.source.requests).toEqual([]);
});

test("overlapping publication and wake checks share a read and cannot use the old snapshot", async () => {
  const { song, settings } = await configured();
  const gateRead = gate();
  const receive = vi.fn();
  settings.holdNextRead(gateRead.promise);
  const wake = settings.beforeWake();
  const handover = settings.handover(receive);
  try {
    expect(settings.beforeWake()).toBe(wake);
    expect(settings.sync()).toBe(wake);
    await settings.change({ custody: false });
    expect(receive).not.toHaveBeenCalled();
    expect(song.composer.triviaReady()).toBe(false);
  } finally { gateRead.release(); }
  await Promise.all([wake, handover]);
  expect(receive).not.toHaveBeenCalled();
  expect(song.composer.triviaReady()).toBe(false);
});

test("an owner denial before a write and a disposed pricing check keep the saved policy", async () => {
  const { song, settings, manage } = await configured();
  const handle = await settings.ports.genius!.open();
  const { generation } = await handle.read();
  settings.ownerAccess(false);
  try {
    await expect(handle.act({ op: "disconnect", generation, requestId: "1".repeat(32) })).rejects.toThrow("Owner access required");
    expect(song.composer.triviaReady()).toBe(true);
  } finally { settings.ownerAccess(true); await handle.dispose(); }

  const close = manage("openrouter");
  await click("Refresh");
  await enter("1.50", "input[inputmode=decimal]");
  const paused = settings.pauseVerification();
  let drained = false;
  let draining: Promise<void>;
  try {
    await click("Save");
    await wait(() => expect(paused.started()).toBe(true));
    close();
    draining = settings.drain().then(() => { drained = true; });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(drained).toBe(false);
    expect(song.composer.triviaReady()).toBe(false);
  } finally { paused.release(); }
  await draining;
  expect(drained).toBe(true);
  expect(song.composer.triviaReady()).toBe(true);
  expect(settings.policy().dailyCents).toBe(72);
});

test("an older dropped request cannot lower an unresolved generation", async () => {
  const { song, settings, manage } = await configured();
  const handle = await settings.ports.genius!.open();
  const { generation } = await handle.read();
  const close = manage("genius");
  await click("Replace");
  await genius("fixture-new-token");
  close();
  try {
    for (const version of [generation + 1, generation]) {
      await settings.change({ drop: true });
      await expect(handle.act({ op: "disconnect", generation: version, requestId: "2".repeat(32) }))
        .rejects.toThrow("Lost before commit");
      await settings.beforeWake();
      expect(song.composer.triviaReady()).toBe(false);
    }
    const first = settings.beforeWake();
    const another = first.then(() => settings.beforeWake());
    const review = settings.sync();
    await Promise.all([another, review]);
    expect(song.composer.triviaReady()).toBe(true);
  } finally { await handle.dispose(); }
});
