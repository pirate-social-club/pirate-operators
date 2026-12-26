import type { NativeGraph } from "./full-native-config.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

/** Whether a signed native graph includes any activity eligible for the
 * community coin (Study, Karaoke, or Dance, including Dance alone). Derived
 * solely from installed activities in COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON,
 * never from socket presence, so the signed graph stays unchanged across
 * upgrades, rollbacks, and restarts while the control service is stopped. */
export function web2GraphHasCoinActivities(
  graph: Pick<NativeGraph, "applicationBindings">,
): boolean {
  const raw = graph.applicationBindings.find(
    (entry) => entry.name === "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON",
  )?.text;
  if (typeof raw !== "string") return false;
  try {
    const parsed = JSON.parse(raw) as {
      activities?: { study?: unknown; karaoke?: unknown; dance?: unknown };
    };
    const activities = parsed?.activities;
    return Boolean(
      activities && (activities.study || activities.karaoke || activities.dance),
    );
  } catch {
    return false;
  }
}

/** Whether a signed binding policy enables (statically or via template) any
 * activity eligible for the community coin (Study, Karaoke, or Dance). */
export function web2PolicyHasCoinActivities(
  policy: Pick<
    Web2RuntimeBindingPolicy,
    "privatePractice" | "privatePracticeTemplate"
  >,
): boolean {
  for (const selection of [
    policy.privatePractice,
    policy.privatePracticeTemplate,
  ]) {
    if (!selection) continue;
    if (
      selection.learning?.study ||
      selection.learning?.karaoke ||
      selection.dance
    ) {
      return true;
    }
  }
  return false;
}
