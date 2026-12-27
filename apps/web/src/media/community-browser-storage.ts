import type { MediaAttempt, MediaAttemptStorage } from "./media-attempt.ts";

export interface ScopedRecord {
  accountId: string;
  communityId: string;
}
export interface ScopedStorage<T> {
  exclusive<R>(work: () => Promise<R>): Promise<R>;
  load(): Promise<T | null>;
  save(value: T): Promise<void>;
  remove(): Promise<void>;
}
export interface BrowserStoragePlatform {
  indexedDB: IDBFactory;
  locks: Pick<LockManager, "request">;
}
export function browserStoragePlatform(): BrowserStoragePlatform {
  if (
    !globalThis.indexedDB ||
    !globalThis.navigator?.locks?.request ||
    typeof File !== "function"
  )
    throw new Error(
      "This browser needs IndexedDB File storage and Web Locks to recover releases safely.",
    );
  return { indexedDB: globalThis.indexedDB, locks: globalThis.navigator.locks };
}
export class ReleaseChanged extends Error {}
export class UnsupportedFileWrite extends Error {}
/** There is a copy, but it is damaged or of another version of this page. Not
 * thrown when the storage itself could not be read. */
export class UnreadableCopy extends Error {}
export type StoredFileBytes = {
  encoding: "bytes/1";
  bytes: ArrayBuffer;
  name: string;
  type: string;
  lastModified: number;
};

export function isStoredFileBytes(
  value: unknown,
  maxBytes: number,
): value is StoredFileBytes {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as StoredFileBytes).encoding === "bytes/1" &&
    (value as StoredFileBytes).bytes instanceof ArrayBuffer &&
    Number.isSafeInteger((value as StoredFileBytes).bytes.byteLength) &&
    (value as StoredFileBytes).bytes.byteLength > 0 &&
    (value as StoredFileBytes).bytes.byteLength <= maxBytes &&
    typeof (value as StoredFileBytes).name === "string" &&
    typeof (value as StoredFileBytes).type === "string" &&
    Number.isSafeInteger((value as StoredFileBytes).lastModified)
  );
}

export async function encodeStoredFile(file: File): Promise<StoredFileBytes> {
  return {
    encoding: "bytes/1",
    bytes: await file.arrayBuffer(),
    name: file.name,
    type: file.type,
    lastModified: file.lastModified,
  };
}

export function decodeStoredFile(value: File | StoredFileBytes): File {
  if (value instanceof File) return value;
  return new File([value.bytes], value.name, {
    type: value.type,
    lastModified: value.lastModified,
  });
}

function containsFile(value: unknown, depth = 0): boolean {
  if (value instanceof File) return true;
  if (depth >= 3 || typeof value !== "object" || value === null) return false;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return false;
  return Object.values(value).some((entry) => containsFile(entry, depth + 1));
}
const DATABASE = "pirate-community-composer-v1";
interface Cell<T> {
  revision: number;
  value: T | null;
  /** Song master digest to the revision that last closed it in this scope. */
  closed?: Record<string, number>;
  closedVersions?: Record<string, number>;
}
/** Web Locks serializes complete scoped operations across tabs; IDB revision
 * CAS also rejects stale writers. Tombstones prevent remove/recreate ABA. */
export function createScopedBrowserStorage<T extends ScopedRecord>(options: {
  accountId: string;
  communityId: string;
  kind: "song" | "media";
  validate(value: T): void;
  /** A progress update under the same lock leaves open forms current. */
  sameRelease?(before: T, after: T): boolean;
  signal?: AbortSignal;
  platform?: BrowserStoragePlatform;
}): Pick<ScopedStorage<T>, "exclusive" | "load"> & {
  revision(): number | null;
  lastClose(master: string): number;
  lastVersionClose(version: string): number;
  hasClosedVersion(revision: number): boolean;
  save(value: T, closedMaster?: string, closedVersion?: string): Promise<void>;
  remove(closedMaster?: string, closedVersion?: string): Promise<void>;
} {
  const platform = options.platform ?? browserStoragePlatform();
  if (!platform.indexedDB || !platform.locks?.request)
    throw new Error("Safe browser storage is unavailable.");
  const key = JSON.stringify([
      options.communityId,
      options.accountId,
      options.kind,
    ]),
    lockName = DATABASE + key;
  let held = false,
    revision: number | null = null,
    closed: Cell<T>["closed"],
    versions: Cell<T>["closedVersions"];
  const validate = (value: T) => {
    if (
      value.accountId !== options.accountId ||
      value.communityId !== options.communityId ||
      "csrf" in value ||
      "session" in value
    )
      throw new Error("Saved release changed private account or community.");
    options.validate(value);
  };
  const open = () =>
    new Promise<IDBDatabase>((resolve, reject) => {
      const request = platform.indexedDB.open(DATABASE, 1);
      let settled = false;
      request.onupgradeneeded = () =>
        request.result.createObjectStore("records");
      request.onblocked = () => {
        settled = true;
        reject(new Error("Browser storage is blocked by another version."));
      };
      request.onerror = () => {
        settled = true;
        reject(request.error);
      };
      request.onsuccess = () => {
        if (settled) request.result.close();
        else {
          settled = true;
          request.result.onversionchange = () => request.result.close();
          resolve(request.result);
        }
      };
    });
  const read = async () => {
    if (!held) throw new Error("Storage requires its scoped exclusive lock.");
    const db = await open();
    try {
      return await new Promise<T | null>((resolve, reject) => {
        const tx = db.transaction("records", "readonly"),
          request = tx.objectStore("records").get(key);
        let cell: Cell<T> | undefined;
        request.onsuccess = () => {
          cell = request.result;
        };
        tx.onabort = tx.onerror = () =>
          reject(tx.error ?? new Error("Saved release read failed."));
        tx.oncomplete = () => {
          try {
            revision = cell?.revision ?? 0;
            closed = options.kind === "song" ? cell?.closed : undefined;
            versions = options.kind === "song" ? cell?.closedVersions : undefined;
            if (!Number.isSafeInteger(revision) || revision < 0)
              throw new Error("Invalid browser storage revision.");
          } catch (error) {
            return reject(error);
          }
          try {
            if (cell?.value) validate(cell.value);
            resolve(cell?.value ?? null);
          } catch (cause) {
            reject(new UnreadableCopy(cause instanceof Error ? cause.message : "", { cause }));
          }
        };
      });
    } finally {
      db.close();
    }
  };
  const write = async (value: T | null, closedMaster?: string, closedVersion?: string) => {
    if (closedMaster !== undefined &&
        (options.kind !== "song" || !/^0x[0-9a-f]{64}$/.test(closedMaster)))
      throw new Error("Invalid closed recording digest.");
    if (closedVersion !== undefined && (!closedMaster || !/^0x[0-9a-f]{64}$/.test(closedVersion)))
      throw new Error("Invalid closed song version digest.");
    if (!held || revision === null)
      throw new Error("Load the scoped revision before changing a release.");
    if (value) validate(value);
    const expected = revision;
    let next = expected + 1;
    let history = closed, closedVersions = versions;
    if (!Number.isSafeInteger(next))
      throw new Error("Browser storage revision exhausted.");
    const db = await open();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("records", "readwrite", {
            durability: "strict",
          }),
          store = tx.objectStore("records"),
          request = store.get(key);
        let conflict = false,
          fileWriteFailed = false;
        request.onsuccess = () => {
          if ((request.result?.revision ?? 0) !== expected) {
            conflict = true;
            tx.abort();
            return;
          }
          try {
            const before = request.result?.value;
            if (closedMaster) {
              history = { ...closed, [closedMaster]: next };
              if (closedVersion) closedVersions = { ...versions, [closedVersion]: next };
            } else if (before && value && options.sameRelease?.(before, value)) next = expected;
            const put = store.put(
              { revision: next, value, ...(history && { closed: history }), ...(closedVersions && { closedVersions }) } satisfies Cell<T>,
              key,
            );
            put.onerror = () => {
              fileWriteFailed =
                (options.kind === "media" || options.kind === "song") &&
                containsFile(value) &&
                put.error?.name === "UnknownError";
              // Let IndexedDB abort the transaction before trying bytes.
            };
          } catch {
            tx.abort();
          }
        };
        tx.oncomplete = () => {
          revision = next;
          closed = history;
          versions = closedVersions;
          resolve();
        };
        tx.onabort = () => {
          const message = "Release could not be saved.";
          reject(
            conflict
              ? new ReleaseChanged("Saved release changed in another context.")
              : fileWriteFailed
                ? new UnsupportedFileWrite(message)
                : new Error(message),
          );
        };
      });
    } finally {
      db.close();
    }
  };
  return {
    exclusive: async (work) =>
      await platform.locks.request(
        lockName,
        {
          mode: "exclusive",
          ...(options.signal ? { signal: options.signal } : {}),
        },
        async () => {
          if (held) throw new Error("Reentrant browser release operation.");
          held = true;
          revision = null;
          try {
            return await work();
          } finally {
            held = false;
            revision = null;
            closed = undefined;
            versions = undefined;
          }
        },
      ),
    revision: () => revision,
    lastClose: (master) => closed?.[master] ?? 0,
    lastVersionClose: version => versions?.[version] ?? 0,
    hasClosedVersion: revision => !!versions && Object.values(versions).includes(revision),
    load: read,
    save: write,
    remove: (closedMaster?: string, closedVersion?: string) => write(null, closedMaster, closedVersion),
  };
}
// Some ephemeral WebKit stores reject File values with UnknownError but
// support ArrayBuffer. Keep the same scoped record and revision in both cases.
// Match the upload limit before materializing a copy of the video.
const boundedVideoSize = (bytes: number) =>
  Number.isSafeInteger(bytes) && bytes > 0 && bytes <= 32 * 1024 * 1024;

type StoredAttempt = Omit<MediaAttempt, "file"> & {
  file: File | StoredFileBytes;
};

export function createBrowserMediaStorage(
  options: Omit<
    Parameters<typeof createScopedBrowserStorage<MediaAttempt>>[0],
    "kind" | "validate"
  >,
): MediaAttemptStorage {
  let useBytes = false;
  const store = createScopedBrowserStorage<StoredAttempt>({
    ...options,
    kind: "media",
    validate: (value) => {
      const file = value.file;
      const valid =
        file instanceof File
          ? file.size === value.intent.bytes
          : file?.encoding === "bytes/1" &&
            file.bytes instanceof ArrayBuffer &&
            file.bytes.byteLength === value.intent.bytes &&
            typeof file.name === "string" &&
            typeof file.type === "string" &&
            Number.isSafeInteger(file.lastModified);
      if (
        value.version !== "pirate.media-attempt/1" ||
        !boundedVideoSize(value.intent.bytes) ||
        !valid
      )
        throw new Error("Saved video File or version is unavailable.");
    },
  });
  return {
    exclusive: store.exclusive,
    revision: store.revision,
    remove: store.remove,
    async load() {
      const value = await store.load();
      if (!value) return null;
      const file = value.file;
      if (file instanceof File) return { ...value, file };
      useBytes = true;
      return {
        ...value,
        file: decodeStoredFile(file),
      };
    },
    async save(value) {
      if (
        !boundedVideoSize(value.intent.bytes) ||
        !(value.file instanceof File) ||
        value.file.size !== value.intent.bytes
      )
        throw new Error("Saved video File or version is unavailable.");
      if (!useBytes) {
        try {
          await store.save(value);
          return;
        } catch (error) {
          if (!(error instanceof UnsupportedFileWrite)) throw error;
        }
      }
      const { file } = value;
      await store.save({
        ...value,
        file: await encodeStoredFile(file),
      });
      useBytes = true;
    },
  };
}
