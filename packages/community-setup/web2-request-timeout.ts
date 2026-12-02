/** The paired proxy waits for the same Wizard action as the browser. Native
 * install includes launch, signed HTTPS readback and hosted redemption. */
export function web2RequestTimeoutMs(method: string, path: string) {
  if (method === "POST") {
    if (path === "/api/web2/install") return 360_000;
    if (path === "/api/web2/installation-prepare" || path === "/api/web2/installation-reselect" || path === "/api/web2/installation-status") return 180_000;
  }
  return 30_000;
}
