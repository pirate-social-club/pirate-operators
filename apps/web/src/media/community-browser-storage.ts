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
export class HeldCapacityFull extends Error {}
export const MAX_HELD_MEDIA = 5;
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
  /** Parked unconfirmed media attempts kept beside the active draft in this scope. */
  held?: T[];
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
  current(): T | null;
  held(): T[];
  save(value: T, closedMaster?: string, closedVersion?: string): Promise<void>;
  remove(closedMaster?: string, closedVersion?: string): Promise<void>;
  writeHeld(nextValue: T | null | "keep", nextHeld: T[]): Promise<void>;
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
  let locked = false,
    revision: number | null = null,
    currentValue: T | null = null,
    valueUnreadable = false,
    closed: Cell<T>["closed"],
    versions: Cell<T>["closedVersions"],
    parked: T[] | undefined,
    parkedUnreadable = false;
  const validate = (value: T) => {
    if (
      typeof value !== "object" ||
      value === null ||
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
      // Version 1 writers replace the entire cell and would drop held files.
      // Keep the store, its song history and active drafts in place.
      const request = platform.indexedDB.open(DATABASE, 2);
      let settled = false;
      request.onupgradeneeded = (event) => {
        if (event.oldVersion === 0) request.result.createObjectStore("records");
      };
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
    if (!locked) throw new Error("Storage requires its scoped exclusive lock.");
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
            currentValue = null;
            valueUnreadable = false;
            closed = options.kind === "song" ? cell?.closed : undefined;
            versions = options.kind === "song" ? cell?.closedVersions : undefined;
            parked = undefined;
            parkedUnreadable = false;
            if (!Number.isSafeInteger(revision) || revision < 0)
              throw new Error("Invalid browser storage revision.");
          } catch (error) {
            return reject(error);
          }
          if (options.kind === "media" && cell?.held !== undefined) {
            try {
              if (!Array.isArray(cell.held))
                throw new Error("Saved held videos are unreadable.");
              for (const entry of cell.held) validate(entry);
              parked = cell.held.length ? [...cell.held] : undefined;
            } catch (cause) {
              parkedUnreadable = true;
              return reject(new UnreadableCopy(cause instanceof Error ? cause.message : "", { cause }));
            }
          }
          try {
            if (cell?.value) validate(cell.value);
            currentValue = cell?.value ?? null;
            resolve(currentValue);
          } catch (cause) {
            valueUnreadable = true;
            reject(new UnreadableCopy(cause instanceof Error ? cause.message : "", { cause }));
          }
        };
      });
    } finally {
      db.close();
    }
  };
  const commitCell = async (params: {
    nextValue: T | null | "keep";
    nextHeld: T[] | undefined;
    closedMaster?: string;
    closedVersion?: string;
  }) => {
    if (!locked || revision === null)
      throw new Error("Load the scoped revision before changing a release.");
    if (parkedUnreadable)
      throw new UnreadableCopy("Saved held videos are unreadable.");
    if (params.nextValue === "keep" && valueUnreadable)
      throw new UnreadableCopy("Saved release is unreadable.");
    if (params.nextValue !== "keep" && params.nextValue !== null)
      validate(params.nextValue);
    if (params.nextHeld) {
      if (options.kind !== "media")
        throw new Error("Held videos are only supported for media storage.");
      for (const entry of params.nextHeld) validate(entry);
    }
    const expected = revision;
    let next = expected + 1;
    let history = closed, closedVersions = versions;
    if (!Number.isSafeInteger(next))
      throw new Error("Browser storage revision exhausted.");
    const normalizedHeld = params.nextHeld?.length ? [...params.nextHeld] : undefined;
    const db = await open();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("records", "readwrite", {
            durability: "strict",
          }),
          store = tx.objectStore("records"),
          request = store.get(key);
        let conflict = false,
          fileWriteFailed = false,
          committedValue: T | null = null;
        request.onsuccess = () => {
          if ((request.result?.revision ?? 0) !== expected) {
            conflict = true;
            tx.abort();
            return;
          }
          try {
            const before = (request.result?.value ?? null) as T | null;
            const value: T | null = params.nextValue === "keep" ? before : params.nextValue;
            committedValue = value;
            if (params.closedMaster) {
              history = { ...closed, [params.closedMaster]: next };
              if (params.closedVersion) closedVersions = { ...versions, [params.closedVersion]: next };
            } else if (
              params.nextValue !== "keep" &&
              before &&
              value &&
              options.sameRelease?.(before, value)
            ) next = expected;
            const put = store.put(
              {
                revision: next,
                value,
                ...(history && { closed: history }),
                ...(closedVersions && { closedVersions }),
                ...(normalizedHeld && { held: normalizedHeld }),
              } satisfies Cell<T>,
              key,
            );
            put.onerror = () => {
              fileWriteFailed =
                (options.kind === "media" || options.kind === "song") &&
                (containsFile(value) || containsFile(normalizedHeld)) &&
                put.error?.name === "UnknownError";
              // Let IndexedDB abort the transaction before trying bytes.
            };
          } catch {
            tx.abort();
          }
        };
        tx.oncomplete = () => {
          revision = next;
          currentValue = committedValue;
          valueUnreadable = false;
          closed = history;
          versions = closedVersions;
          parked = normalizedHeld;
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
  const write = async (value: T | null, closedMaster?: string, closedVersion?: string) => {
    if (closedMaster !== undefined &&
        (options.kind !== "song" || !/^0x[0-9a-f]{64}$/.test(closedMaster)))
      throw new Error("Invalid closed recording digest.");
    if (closedVersion !== undefined && (!closedMaster || !/^0x[0-9a-f]{64}$/.test(closedVersion)))
      throw new Error("Invalid closed song version digest.");
    await commitCell({ nextValue: value, nextHeld: parked, closedMaster, closedVersion });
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
          if (locked) throw new Error("Reentrant browser release operation.");
          locked = true;
          revision = null;
          try {
            return await work();
          } finally {
            locked = false;
            revision = null;
            currentValue = null;
            valueUnreadable = false;
            closed = undefined;
            versions = undefined;
            parked = undefined;
            parkedUnreadable = false;
          }
        },
      ),
    revision: () => revision,
    lastClose: (master) => closed?.[master] ?? 0,
    lastVersionClose: version => versions?.[version] ?? 0,
    hasClosedVersion: revision => !!versions && Object.values(versions).includes(revision),
    current: () => {
      if (!locked || revision === null)
        throw new Error("Load the scoped revision before reading a release.");
      if (valueUnreadable)
        throw new UnreadableCopy("Saved release is unreadable.");
      return currentValue;
    },
    held: () => {
      if (!locked || revision === null)
        throw new Error("Load the scoped revision before reading held releases.");
      if (parkedUnreadable)
        throw new UnreadableCopy("Saved held videos are unreadable.");
      return parked ? [...parked] : [];
    },
    load: read,
    save: write,
    remove: (closedMaster?: string, closedVersion?: string) => write(null, closedMaster, closedVersion),
    writeHeld: (nextValue: T | null | "keep", nextHeld: T[]) =>
      commitCell({ nextValue, nextHeld }),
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
      const bytes = value.intent?.bytes;
      const valid =
        file instanceof File
          ? file.size === bytes
          : file?.encoding === "bytes/1" &&
            file.bytes instanceof ArrayBuffer &&
            file.bytes.byteLength === bytes &&
            typeof file.name === "string" &&
            typeof file.type === "string" &&
            Number.isSafeInteger(file.lastModified);
      if (
        value.version !== "pirate.media-attempt/1" ||
        !boundedVideoSize(bytes) ||
        !valid
      )
        throw new Error("Saved video File or version is unavailable.");
    },
  });
  const sameHeldEntry = (a: StoredAttempt, b: StoredAttempt) =>
    Boolean(
      (a.intent?.requestId && a.intent.requestId === b.intent?.requestId) ||
        (b.status?.id !== undefined && a.status?.id === b.status.id),
    );
  const decodeAttempt = (value: StoredAttempt): MediaAttempt => {
    const file = value.file;
    if (file instanceof File) return { ...value, file };
    useBytes = true;
    return {
      ...value,
      file: decodeStoredFile(file),
    };
  };
  const encodeAttempt = async (
    value: MediaAttempt | StoredAttempt,
  ): Promise<StoredAttempt> =>
    value.file instanceof File
      ? { ...value, file: await encodeStoredFile(value.file) }
      : value;
  const encodeAll = (entries: readonly StoredAttempt[]) =>
    Promise.all(entries.map(encodeAttempt));
  const checkLiveFile = (value: MediaAttempt) => {
    if (
      !boundedVideoSize(value.intent?.bytes) ||
      !(value.file instanceof File) ||
      value.file.size !== value.intent.bytes
    )
      throw new Error("Saved video File or version is unavailable.");
  };
  return {
    exclusive: store.exclusive,
    revision: store.revision,
    async remove() {
      if (!useBytes) {
        try {
          await store.remove();
          return;
        } catch (error) {
          if (!(error instanceof UnsupportedFileWrite)) throw error;
        }
      }
      await store.writeHeld(null, await encodeAll(store.held()));
      useBytes = true;
    },
    async load() {
      const value = await store.load();
      return value ? decodeAttempt(value) : null;
    },
    async held() {
      return store.held().map(decodeAttempt);
    },
    async save(value) {
      checkLiveFile(value);
      if (!useBytes) {
        try {
          await store.save(value);
          return;
        } catch (error) {
          if (!(error instanceof UnsupportedFileWrite)) throw error;
        }
      }
      const encoded = await encodeAttempt(value);
      const encodedHeld = await encodeAll(store.held());
      await store.writeHeld(encoded, encodedHeld);
      useBytes = true;
    },
    async parkHeld(record) {
      checkLiveFile(record);
      const existing = store.held();
      if (existing.some((entry) => sameHeldEntry(entry, record)))
        throw new ReleaseChanged("A saved video already uses this identity.");
      if (existing.length >= MAX_HELD_MEDIA)
        throw new HeldCapacityFull("Too many unconfirmed videos are already kept aside.");
      if (!useBytes) {
        try {
          await store.writeHeld(null, [...existing, record]);
          return;
        } catch (error) {
          if (!(error instanceof UnsupportedFileWrite)) throw error;
        }
      }
      const encoded = await encodeAttempt(record);
      const encodedExisting = await encodeAll(existing);
      await store.writeHeld(null, [...encodedExisting, encoded]);
      useBytes = true;
    },
    async settleHeld(requestId) {
      const existing = store.held();
      const remaining = existing.filter((entry) => entry.intent.requestId !== requestId);
      if (remaining.length === existing.length) return;
      if (remaining.length !== existing.length - 1)
        throw new UnreadableCopy("Ambiguous saved video identity.");
      if (!useBytes) {
        try {
          await store.writeHeld("keep", remaining);
          return;
        } catch (error) {
          if (!(error instanceof UnsupportedFileWrite)) throw error;
        }
      }
      const activeValue = store.current();
      await store.writeHeld(
        activeValue ? await encodeAttempt(activeValue) : null,
        await encodeAll(remaining),
      );
      useBytes = true;
    },
  };
}
