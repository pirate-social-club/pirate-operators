// The order of the steps before the wallet, shared by the Wizard and its unit
// tests. Storage comes before the address: saving the Filebase key uses no
// domain, origin or hostname, and nothing after it is reachable without it.

/** The steps supported by the installed Web2 controller. */
export const SETUP_STEPS = ["name", "storage", "addresses", "speech", "approve"] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];

/** The setup steps shown for this installation's authenticated feature choice. */
export function setupSteps(speechRequired = true): readonly SetupStep[] {
  return speechRequired ? SETUP_STEPS : SETUP_STEPS.filter((step) => step !== "speech");
}

/** Where a fresh or reloaded session opens: the earliest unfinished step. */
export function openingScreen(saved: {
  name: boolean;
  /** A checked key is saved, and no earlier save is unanswered. */
  storage: boolean;
  domain: "none" | "unverified" | "verified";
  speech: boolean;
  /** Omitted or unresolved fails closed (speech required). */
  speechRequired?: boolean;
}): "name" | "storage" | "addresses" | "records" | "speech" | "wallet" {
  if (!saved.name) return "name";
  if (!saved.storage) return "storage";
  if (saved.domain === "none") return "addresses";
  if (saved.domain === "unverified") return "records";
  if (saved.speechRequired === false) return "wallet";
  return saved.speech ? "wallet" : "speech";
}

/** Where a saved key leads. An address that is already settled is not asked
 * for again. A renamed community returns to it, which saves the new name with
 * the same verified domain. */
export function afterStorage(saved: {
  address: boolean;
  speech: boolean;
  /** Omitted or unresolved fails closed (speech required). */
  speechRequired?: boolean;
}): "addresses" | "speech" | "wallet" {
  if (!saved.address) return "addresses";
  if (saved.speechRequired === false) return "wallet";
  return saved.speech ? "wallet" : "speech";
}
