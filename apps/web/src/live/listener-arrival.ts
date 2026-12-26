/** Always ask this site, never a host named by the link or an early answer. */
export async function readListenerIdentity<T>(
  path: "/.well-known/pirate-client.json" | "/api/public/community",
  signal?: AbortSignal,
): Promise<T> {
  const deadline = AbortSignal.timeout(10_000);
  const bound = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const response = await fetch(path, {
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    headers: { accept: "application/json" },
    signal: bound,
  });
  if (!response.ok || response.redirected) throw new Error("listener_read_failed");
  const result = await response.json();
  if (bound.aborted) throw bound.reason;
  return result;
}
