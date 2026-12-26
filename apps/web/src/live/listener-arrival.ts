/** Undefined is a direct visit. A broken link must stay distinguishable from one. */
export function listenerCommunity(url: URL): string | null | undefined {
  const ids = url.searchParams.getAll("listenerCommunity");
  const origins = url.searchParams.getAll("listenerOrigin");
  if (!ids.length && !origins.length) return undefined;
  if (ids.length !== 1 || origins.length !== 1 || url.protocol !== "https:" ||
      origins[0] !== url.origin || !/^0x[0-9a-f]{64}$/.test(ids[0])) return null;
  return ids[0];
}

/** Always ask this site, never a host named by the link or an early answer. */
export async function readListenerIdentity<T>(
  path: "/.well-known/pirate-client.json" | "/api/public/community",
  signal?: AbortSignal,
): Promise<T> {
  const deadline = AbortSignal.timeout(10_000);
  const response = await fetch(path, {
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    headers: { accept: "application/json" },
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
  if (!response.ok || response.redirected) throw new Error("listener_read_failed");
  return response.json();
}
