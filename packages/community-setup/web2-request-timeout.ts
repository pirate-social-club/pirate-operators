/** Shared by the paired browser and its loopback proxy. Hosting and native
 * installation can still finish after the caller's response deadline. */
export function web2RequestTimeoutMs(method: string, path: string) {
  if (method !== "POST") return 30_000;
  switch (path) {
    case "/api/web2/installation-prepare":
      return 420_000;
    case "/api/web2/install":
    case "/api/web2/publishing-attach":
    case "/api/web2/publishing-reconcile":
      return 360_000;
    case "/api/web2/installation-reselect":
    case "/api/web2/installation-status":
    case "/api/web2/publishing-prepare":
    case "/api/web2/publishing-authorize":
      return 180_000;
    default:
      return 30_000;
  }
}
