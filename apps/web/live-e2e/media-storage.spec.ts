import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";

test("upgrading keeps both drafts and fences old tabs before they can erase parked files", async ({ page }) => {
  const source = await readFile(
    new URL("../src/media/community-browser-storage.ts", import.meta.url), "utf8",
  );
  await page.route("https://storage.example/**", route => route.fulfill(
    route.request().url().endsWith(".js")
      ? { contentType: "text/javascript", body: stripTypeScriptTypes(source) }
      : { contentType: "text/html", body: "<!doctype html><title>Storage</title>" },
  ));
  await page.goto("https://storage.example/");
  const result = await page.evaluate(async () => {
    const name = "pirate-community-composer-v1";
    const openOld = () => new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore("records");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const old = await openOld();
    old.onversionchange = () => old.close();
    const scope = { accountId: "member", communityId: "community" };
    const key = (kind: string) => JSON.stringify(["community", "member", kind]);
    const draft = {
      ...scope, version: "pirate.media-attempt/1",
      file: {
        encoding: "bytes/1", name: "take.mp4", type: "video/mp4", lastModified: 123,
        bytes: new TextEncoder().encode("take").buffer,
      },
      intent: { bytes: 4, requestId: "first" },
    };
    await new Promise<void>((resolve, reject) => {
      const tx = old.transaction("records", "readwrite");
      tx.objectStore("records").put({ revision: 7, value: draft }, key("media"));
      tx.objectStore("records").put({
        revision: 9, value: { ...scope, title: "Draft" }, closed: { previous: 8 },
      }, key("song"));
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    const url = "/storage.js";
    const { createBrowserMediaStorage, createScopedBrowserStorage } = await import(url);
    const store = createBrowserMediaStorage(scope);
    await store.exclusive(async () => {
      const copy = await store.load();
      await store.parkHeld({ ...copy, missing: true });
    });
    const legacy = await openOld().then(
      db => { db.close(); return "opened"; }, (error: DOMException) => error.name,
    );
    const song = createScopedBrowserStorage({ ...scope, kind: "song", validate() {} });
    const history = await song.exclusive(async () => [
      (await song.load()).title, song.revision(), song.lastClose("previous"),
    ]);
    return store.exclusive(async () => ({
      active: await store.load(), revision: store.revision(),
      bytes: await (await store.held())[0].file.text(), history, legacy,
    }));
  });
  expect(result).toEqual({
    active: null, revision: 8, bytes: "take", history: ["Draft", 9, 8], legacy: "VersionError",
  });
});

test("an aborted File write can recover bytes, but never override a newer release", async ({
  page,
}) => {
  const source = await readFile(
    new URL("../src/media/community-browser-storage.ts", import.meta.url),
    "utf8",
  );
  await page.route("https://storage.example/**", (route) =>
    route.request().url().endsWith(".js")
      ? route.fulfill({
          contentType: "text/javascript",
          body: stripTypeScriptTypes(source),
        })
      : route.fulfill({
          contentType: "text/html",
          body: "<!doctype html><title>Storage</title>",
        }),
  );
  await page.goto("https://storage.example/");
  const result = await page.evaluate(async () => {
    const url = "/storage.js";
    const { createBrowserMediaStorage } = await import(url);
    const scope = { accountId: "member", communityId: "community" };
    const store = createBrowserMediaStorage(scope);
    const file = new File([new Uint8Array([9, 4, 1])], "take.mp4", {
      type: "video/mp4",
      lastModified: 12345,
    });
    const value = {
      ...scope,
      file,
      version: "pirate.media-attempt/1",
      intent: { bytes: 3 },
    };
    // Reproduce the request error followed by transaction abort from an
    // ephemeral WebKit profile. All other requests use real IndexedDB.
    const put = IDBObjectStore.prototype.put;
    const writes: string[] = [];
    let failBytes = false;
    let failure = "QuotaExceededError";
    IDBObjectStore.prototype.put = function (cell, key) {
      const native = cell.value?.file instanceof File;
      writes.push(native ? "file" : "bytes");
      if (failure === "DataCloneError")
        throw new DOMException("clone", failure);
      if (!native && !failBytes) return put.call(this, cell, key);
      const request = new EventTarget() as IDBRequest<IDBValidKey>;
      Object.defineProperty(request, "error", {
        value: new DOMException("write", failure),
      });
      queueMicrotask(() => {
        request.onerror?.call(request, new Event("error"));
        this.transaction.abort();
      });
      return request;
    };
    try {
      return await store.exclusive(async () => {
        await store.load();
        const quota = await store.save(value).then(
          () => "accepted",
          (e: Error) => e.message,
        );
        const saveError = () =>
          store.save(value).then(
            () => "accepted",
            (e: Error) => e.constructor.name + " " + e.message,
          );
        failure = "DataCloneError";
        const sync = await saveError();
        failure = "UnknownError";
        failBytes = true;
        const bytes = await saveError();
        failBytes = false;
        await store.save(value);
        const tooBig = new File([], "large.mp4");
        const size = 32 * 1024 * 1024 + 1;
        Object.defineProperty(tooBig, "size", { value: size });
        let read = false;
        tooBig.arrayBuffer = async () => {
          read = true;
          return new ArrayBuffer(0);
        };
        const large = await store
          .save({ ...value, file: tooBig, intent: { bytes: size } })
          .then(
            () => "accepted",
            (e: Error) => e.message,
          );
        return { quota, sync, bytes, large, read, writes };
      });
    } finally {
      IDBObjectStore.prototype.put = put;
    }
  });
  expect(result).toEqual({
    quota: "Release could not be saved.",
    sync: "Error Release could not be saved.",
    bytes: "Error Release could not be saved.",
    large: "Saved video File or version is unavailable.",
    read: false,
    writes: ["file", "file", "file", "bytes", "file", "bytes"],
  });
  await page.reload();
  const saved = await page.evaluate(async () => {
    const url = "/storage.js";
    const { createBrowserMediaStorage } = await import(url);
    const scope = { accountId: "member", communityId: "community" };
    // Model a second writer that bypasses Web Locks. The revision check
    // must still prevent an old copy from replacing a removal tombstone.
    const stale = createBrowserMediaStorage(scope);
    const current = createBrowserMediaStorage({
      ...scope,
      platform: {
        indexedDB,
        locks: {
          request: (
            _name: string,
            _options: unknown,
            work: () => Promise<unknown>,
          ) => work(),
        },
      },
    });
    const { value, conflict } = await stale.exclusive(async () => {
      const value = await stale.load();
      await current.exclusive(async () => {
        await current.load();
        await current.remove();
      });
      const conflict = await stale.save(value).then(
        () => "accepted",
        (e: Error) => e.message,
      );
      return { value, conflict };
    });
    return {
      file: value.file instanceof File,
      name: value.file.name,
      type: value.file.type,
      lastModified: value.file.lastModified,
      bytes: Array.from(new Uint8Array(await value.file.arrayBuffer())),
      conflict,
      after: await current.exclusive(() => current.load()),
    };
  });
  expect(saved).toEqual({
    file: true,
    name: "take.mp4",
    type: "video/mp4",
    lastModified: 12345,
    bytes: [9, 4, 1],
    conflict: "Saved release changed in another context.",
    after: null,
  });
  // A damaged record is told apart from storage that fails, and can be removed.
  const damaged = await page.evaluate(async () => {
    const url = "/storage.js";
    const { createBrowserMediaStorage, UnreadableCopy } = await import(url);
    const scope = { accountId: "member", communityId: "community" };
    const db = await new Promise<IDBDatabase>((done, reject) => {
      const request = indexedDB.open("pirate-community-composer-v1");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => done(request.result);
    });
    await new Promise<void>((done) => {
      const tx = db.transaction("records", "readwrite");
      tx.objectStore("records").put(
        { revision: 40, value: { ...scope, version: "pirate.media-attempt/2" } },
        JSON.stringify(["community", "member", "media"]),
      );
      tx.oncomplete = () => done();
    });
    db.close();
    const store = createBrowserMediaStorage(scope);
    return store.exclusive(async () => {
      const unreadable = await store.load().then(() => false, (error: unknown) => error instanceof UnreadableCopy);
      await store.remove();
      return { unreadable, after: await store.load() };
    });
  });
  expect(damaged).toEqual({ unreadable: true, after: null });
});
