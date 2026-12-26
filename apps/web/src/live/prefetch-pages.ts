// Sequential prefetching for off-Home page chunks once the first video is
// moving or the page has been quiet, skipping Data Saver and 2g connections.

interface NetworkInformationLike {
  readonly saveData?: boolean;
  readonly effectiveType?: string;
}

/** True unless the browser signals Data Saver or a 2g-class connection. */
export function mayPrefetchPages(
  nav: { readonly connection?: NetworkInformationLike } | undefined =
    typeof navigator === "undefined"
      ? undefined
      : (navigator as Navigator & { readonly connection?: NetworkInformationLike }),
): boolean {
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

/** Loads each page module one after another, stopping on cancel, restricted
 * network, or a failed fetch (such as a stale tab after an update). */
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
