/** Shared by the paired browser and its loopback proxy. Hosting and native
 * installation can still finish after the caller's response deadline. */
export function web2RequestTimeoutMs(method: string, path: string) {
  if (method !== "POST") return 30_000;
  switch (path) {
    case "/api/web2/ens-publish":
      return 600_000;
    case "/api/web2/installation-prepare":
    case "/api/web2/publishing-attach":
    case "/api/web2/publishing-reconcile":
    case "/api/web2/activation-confirm":
    case "/api/web2/activation-reconcile":
      return 420_000;
    case "/api/web2/install":
      return 360_000;
    case "/api/web2/installation-reselect":
    case "/api/web2/installation-status":
    case "/api/web2/installation-observe":
    case "/api/web2/publishing-prepare":
    case "/api/web2/publishing-authorize":
    case "/api/web2/activation-prepare":
    case "/api/web2/ens-check":
    case "/api/web2/storage-save":
    case "/api/web2/storage-reconcile":
    case "/api/web2/storage-check":
      return 180_000;
    // Up to three reads of the ENS name, each with 30 seconds.
    case "/api/names/save":
      return 120_000;
    // Only exact enrollment actions share the hosted client's minute.
    case "/api/web2/prepare":
    case "/api/web2/resume-prepare":
    case "/api/web2/authorize":
    case "/api/web2/redeem":
    case "/api/web2/registration-status":
    case "/api/web2/reconcile":
    case "/api/web2/topup":
      return 60_000;
    // Coin launch confirmation can wait up to 20 s for Started event indexing.
    case "/api/web2/coin-confirm-launch":
    case "/api/web2/coin-prepare-launch":
    case "/api/web2/coin-refresh":
      return 45_000;
    default:
      return 30_000;
  }
}
