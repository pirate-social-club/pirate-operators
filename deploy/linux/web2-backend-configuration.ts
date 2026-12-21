/** Closed key sets for an installed service-secrets/backend.json. The upgrade
 * planner and its offline preparation must agree on them, and neither may
 * accept a shape that web2-production-bootstrap.ts refuses at service start. */
const KEYS = [
  "bindingPolicy", "bootstrap", "canonicalIngress", "controlDirectory", "dns",
  "installationId", "keyAgent", "keyAuthenticationFile", "managedInputsFile",
  "managedInputsTrust", "media", "rpcTransportUrl", "schema", "signingOrigin",
  "trust", "wizard", "wizardDirectory",
];

/** The mirror setting was added after speech became mandatory. A configuration
 * that names a mirror without speech was never accepted by any release. */
export function knownBackendConfigurationKeys(config: Record<string, unknown>): boolean {
  const speech = Object.hasOwn(config, "speech");
  const mirror = Object.hasOwn(config, "ensMirrorAdmissionFile");
  if (mirror) {
    const file = config.ensMirrorAdmissionFile;
    if (!speech || typeof file !== "string" || !file.startsWith("/") ||
        file.length > 1024 || /[\x00-\x1f\x7f]/.test(file)) return false;
  }
  const expected = [...KEYS, ...(speech ? ["speech"] : []), ...(mirror ? ["ensMirrorAdmissionFile"] : [])];
  return Object.keys(config).sort().join(",") === expected.sort().join(",");
}
