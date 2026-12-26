// Sequential prefetching for off-Home page chunks once the first video is
// moving or the page has been quiet, skipping hidden/offline tabs, Data Saver,
// and 2g connections. Uses plain fetch() when early-reads exposes the built
// chunk URLs so a failed background fetch never poisons the browser's ESM
// module map (whatwg/html issue 6768).

interface NetworkInformationLike {
  readonly saveData?: boolean;
  readonly effectiveType?: string;
}

interface NavigatorPrefetchLike {
  readonly onLine?: boolean;
  readonly connection?: NetworkInformationLike;
}

interface DocumentVisibilityLike {
  readonly visibilityState?: string;
}

/** True only while the tab is visible, the browser reports online, and neither
 * Data Saver nor a 2g-class connection is active. */
export function mayPrefetchPages(
  nav: NavigatorPrefetchLike | undefined =
    typeof navigator === "undefined"
      ? undefined
      : (navigator as Navigator & NavigatorPrefetchLike),
  doc: DocumentVisibilityLike | undefined =
    typeof document === "undefined" ? undefined : document,
): boolean {
  if (doc?.visibilityState === "hidden") return false;
  if (nav?.onLine === false) return false;
  const connection = nav?.connection;
  if (!connection) return true;
  if (connection.saveData === true) return false;
  if (
    connection.effectiveType === "slow-2g" ||
    connection.effectiveType === "2g"
  )
    return false;
  return true;
}

const fetchedFiles = new Set<string>();
const inFlightFiles = new Map<string, Promise<void>>();

function fetchCodeFile(
  file: string,
  transport: typeof fetch,
): Promise<void> {
  if (fetchedFiles.has(file)) return Promise.resolve();
  const active = inFlightFiles.get(file);
  if (active) return active;
  const pending = (async () => {
    const response = await transport(`/${file}`, {
      credentials: "same-origin",
    });
    if (!response.ok) {
      throw new Error(`prefetch_${response.status}`);
    }
    await response.arrayBuffer();
    fetchedFiles.add(file);
  })().finally(() => {
    inFlightFiles.delete(file);
  });
  inFlightFiles.set(file, pending);
  return pending;
}

/** Fetches the built files listed in `<script data-code-<name>>` into the HTTP
 * cache without touching the browser's ESM module map. Returns null when no
 * data-code attribute is present (such as dev mode or unit tests). */
export function prefetchCodeFiles(
  name: string,
  transport: typeof fetch = fetch,
): Promise<void> | null {
  if (typeof document === "undefined") return null;
  const attr = document
    .querySelector<HTMLScriptElement>(`script[data-code-${name}]`)
    ?.getAttribute(`data-code-${name}`);
  const files = attr?.split(" ").filter(Boolean) ?? [];
  if (files.length === 0) return null;
  return (async () => {
    for (const file of files) {
      await fetchCodeFile(file, transport);
    }
  })();
}

/** Returns a prefetch step that uses plain fetch() when built chunk URLs are
 * exposed on the early-reads script, falling back to `fallbackLoad` otherwise. */
export function createPrefetchStep(
  name: string,
  fallbackLoad: () => Promise<unknown>,
  transport: typeof fetch = fetch,
): () => Promise<unknown> {
  return () => prefetchCodeFiles(name, transport) ?? fallbackLoad();
}

/** Loads each page module one after another, stopping on cancel, hidden/offline
 * tab, restricted network, or the first failed fetch. */
export async function prefetchPagesSequentially(
  loaders: readonly (() => Promise<unknown>)[],
  shouldContinue: () => boolean,
): Promise<void> {
  for (const load of loaders) {
    if (!shouldContinue() || !mayPrefetchPages()) return;
    try {
      await load();
    } catch {
      return;
    }
  }
}
