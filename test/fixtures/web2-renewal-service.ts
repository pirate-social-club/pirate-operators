import { registerHooks } from "node:module";
import type { ManagedPublishingRegistration } from "../../packages/release/managed-publishing-admission.ts";

export async function readPinnedManagedCommunity(
  r: ManagedPublishingRegistration,
) {
  return (r.registrationOriginal.plan as { config: unknown }).config;
}
export async function offlineService() {
  const observer = new URL(
    "../../services/shared-recognition-configuration.ts",
    import.meta.url,
  ).href;
  const service = new URL(
    "../../services/managed-publishing-admission.ts",
    import.meta.url,
  ).href;
  // Only the admission service uses the synthetic canonical observer. The
  // Linux installer must still import the ordinary recognition module.
  const hook = registerHooks({
    resolve(specifier, context, next) {
      const result = next(specifier, context);
      return context.parentURL === service && result.url === observer
        ? { url: import.meta.url, shortCircuit: true }
        : result;
    },
  });
  try {
    return (await import("../../services/managed-publishing-admission.ts"))
      .configuredPublishingAdmission;
  } finally {
    hook.deregister();
  }
}
