import assert from "node:assert/strict";
import test from "node:test";
import {
  createBrowserSongStorage,
  type CommunitySongDraft,
} from "../src/media/community-song-controller.ts";
import type { BrowserStoragePlatform } from "../src/media/community-browser-storage.ts";

function containsFile(value: unknown, depth = 0): boolean {
  if (value instanceof File) return true;
  if (depth >= 4 || typeof value !== "object" || value === null) return false;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return false;
  return Object.values(value).some((entry) => containsFile(entry, depth + 1));
}

function fakePrivateWebKitPlatform() {
  const records = new Map<string, unknown>();
  let filePutAttempts = 0;
  let totalPutAttempts = 0;

  const indexedDB = {
    open() {
      const request: Record<string, unknown> = {};
      queueMicrotask(() => {
        const db = {
          onversionchange: null,
          close() {},
          transaction(_name: string, _mode: string) {
            const tx: Record<string, unknown> = {
              error: null,
              oncomplete: null,
              onabort: null,
              onerror: null,
              abort() {
                queueMicrotask(() => {
                  (tx.onabort as (() => void) | null)?.();
                });
              },
              objectStore() {
                return {
                  get(key: string) {
                    const req: Record<string, unknown> = { result: undefined };
                    queueMicrotask(() => {
                      req.result = records.get(key);
                      (req.onsuccess as (() => void) | null)?.();
                      if (_mode === "readonly") {
                        queueMicrotask(() => {
                          (tx.oncomplete as (() => void) | null)?.();
                        });
                      }
                    });
                    return req;
                  },
                  put(val: unknown, key: string) {
                    totalPutAttempts += 1;
                    const req: Record<string, unknown> = { error: null };
                    queueMicrotask(() => {
                      if (containsFile(val)) {
                        filePutAttempts += 1;
                        const err = new DOMException(
                          "Failed to write File in private browsing",
                          "UnknownError",
                        );
                        req.error = err;
                        tx.error = err;
                        (req.onerror as (() => void) | null)?.();
                        (tx.onabort as (() => void) | null)?.();
                        return;
                      }
                      records.set(key, structuredClone(val));
                      (req.onsuccess as (() => void) | null)?.();
                      (tx.oncomplete as (() => void) | null)?.();
                    });
                    return req;
                  },
                };
              },
            };
            return tx;
          },
        };
        request.result = db;
        (request.onsuccess as (() => void) | null)?.();
      });
      return request;
    },
  } as unknown as IDBFactory;

  const locks = {
    request: async (
      _name: string,
      _options: LockOptions,
      callback: (lock: Lock | null) => Promise<unknown>,
    ) => await callback({} as Lock),
  } as unknown as BrowserStoragePlatform["locks"];

  return {
    records,
    platform: { indexedDB, locks } satisfies BrowserStoragePlatform,
    stats: () => ({ filePutAttempts, totalPutAttempts }),
  };
}

function makeDraft(): CommunitySongDraft {
  const audio = new File(["master-bytes"], "master.mp3", {
    type: "audio/mpeg",
    lastModified: 1_700_000_000_000,
  });
  const instrumental = new File(["inst-bytes"], "inst.mp3", {
    type: "audio/mpeg",
    lastModified: 1_700_000_000_001,
  });
  const vocals = new File(["vocal-bytes"], "vocals.mp3", {
    type: "audio/mpeg",
    lastModified: 1_700_000_000_002,
  });
  const cover = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], "cover.jpg", {
    type: "image/jpeg",
    lastModified: 1_700_000_000_003,
  });
  return {
    version: "pirate.community-song-draft/1",
    accountId: "11111111-1111-4111-8111-111111111111",
    communityId: "community-1",
    authorId: "author-1",
    requestId: "req-1",
    body: {
      title: "Private Browsing Song",
      language: "en",
      lyrics: "Line one",
      original: true,
      acceptedPolicy: "pirate-owner-catalog/2026-11-13/1",
      audioSha256: "a".repeat(64),
      audioBytes: audio.size,
    },
    bodyDigest: "b".repeat(64),
    files: { audio, instrumental, vocals },
    hashes: { audio: "a".repeat(64), instrumental: "c".repeat(64), vocals: "d".repeat(64) },
    cover: { file: cover, sha256: "e".repeat(64), stored: false },
    master: false,
    stems: { instrumental: false, vocals: false },
    pending: "reserve",
  };
}

test("song storage falls back to ArrayBuffer bytes on UnknownError and reloads Files intact", async () => {
  const { platform, stats } = fakePrivateWebKitPlatform();
  const owner = {
    accountId: "11111111-1111-4111-8111-111111111111",
    authorId: "author-1",
    communityId: "community-1",
    active: () => true,
    csrf: () => "csrf",
    signal: new AbortController().signal,
    dispose() {},
  } as unknown as Parameters<typeof createBrowserSongStorage>[0];
  const draft = makeDraft();
  const store = createBrowserSongStorage(owner, platform);

  await store.exclusive(async () => {
    assert.equal(await store.load(), null);
    await store.save(draft);
    // Subsequent save in the same session should remember bytes mode and skip File put.
    await store.save({ ...draft, pending: "cover" });
  });
  assert.equal(stats().filePutAttempts, 1);

  // Fresh storage instance (simulating reload) decodes stored bytes back into File instances.
  const reloaded = createBrowserSongStorage(owner, platform);
  const loaded = await reloaded.exclusive(() => reloaded.load());
  assert.ok(loaded);
  assert.equal(loaded.pending, "cover");
  assert.ok(loaded.files.audio instanceof File);
  assert.ok(loaded.files.instrumental instanceof File);
  assert.ok(loaded.files.vocals instanceof File);
  assert.ok(loaded.cover?.file instanceof File);
  assert.equal(await loaded.files.audio.text(), "master-bytes");
  assert.equal(await loaded.files.instrumental.text(), "inst-bytes");
  assert.equal(await loaded.files.vocals.text(), "vocal-bytes");
  assert.equal(loaded.cover?.file.name, "cover.jpg");
  assert.deepEqual(
    new Uint8Array(await loaded.cover!.file!.arrayBuffer()),
    new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
  );
});

// Closing must not leak the recording into the tombstone, cross an account
// or community boundary, or leave evidence behind when a stale write fails.
test("song closes keep only scoped digests and revisions through byte fallback and removal", async () => {
  const { platform, records } = fakePrivateWebKitPlatform();
  const draft = makeDraft();
  const { accountId, communityId, authorId } = draft;
  const storage = (account = accountId, community = communityId) =>
    createBrowserSongStorage({
      accountId: account, communityId: community, authorId,
      signal: new AbortController().signal,
    } as Parameters<typeof createBrowserSongStorage>[0], platform);
  const key = JSON.stringify([communityId, accountId, "song"]);
  // A tombstone written before the browser retained close evidence.
  records.set(key, { revision: 7, value: null });
  const first = "0x" + "1".repeat(64), second = "0x" + "2".repeat(64);
  const stale = storage(), writer = storage();
  await stale.exclusive(async () => {
    assert.equal(await stale.load(), null);
    await writer.exclusive(async () => {
      assert.equal(await writer.load(), null);
      await writer.save({ ...draft, hashes: { ...draft.hashes, audio: first } });
      await writer.remove(first);
    });
    // This platform lets two writers race the IndexedDB revision check.
    await assert.rejects(stale.remove(second), /another tab/);
  });
  assert.deepEqual(records.get(key), { revision: 9, value: null, closed: { [first]: 9 } });
  const next = storage();
  await next.exclusive(async () => {
    assert.equal(await next.load(), null);
    await next.save(draft);
    await next.save({ ...draft, requestId: "req-2", hashes: { ...draft.hashes, audio: second }, previous: draft });
    await next.save(draft, second);
    await next.remove();
  });
  assert.deepEqual(records.get(key), { revision: 13, value: null, closed: { [first]: 9, [second]: 12 } });
  for (const other of [storage("another-account"), storage(accountId, "another-community")]) {
    await other.exclusive(async () => {
      assert.equal(await other.load(), null);
      assert.equal(other.lastClose?.(first), 0);
      assert.equal(other.lastClose?.(second), 0);
    });
  }
});
