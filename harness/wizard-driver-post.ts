// The page starts work on mount and after each update. Gate the request
// itself, including automatic requests made while no button is being clicked.
export type DriverScope = false | "setup" | "dns" | "install" | "publish" | "activate";

const effects = {
  setup: ["identity-save", "dns-select", "storage-save", "speech-save", "prepare", "authorize", "approval-renew", "installation-prepare"],
  dns: [],
  install: ["install"],
  publish: ["publishing-authorize", "publishing-attach"],
  activate: ["activation-prepare", "activation-confirm", "telegram-connect"],
};
const observations = {
  setup: ["storage-check", "speech-check", "signing-preflight"],
  dns: ["dns-check"],
  install: ["installation-observe"],
  publish: ["publishing-reconcile"],
  activate: ["activation-reconcile"],
};

export function createDriverPostGate() {
  let scope: DriverScope = false;
  const sent = new Set<string>();
  let held = false;
  let preflightHeld = false;
  return {
    set(next: DriverScope) {
      scope = next;
      if (next === "activate") held = false;
      if (next === "setup") preflightHeld = false;
    },
    activationHeld: () => held,
    preflightHeld: () => preflightHeld,
    async permit(action: string, recorded: () => Promise<boolean> = async () => false) {
      if (!scope) {
        if (action === "signing-preflight") preflightHeld = true;
        return false;
      }
      // Preparation pins content. Refuse the automatic request outright.
      // The driver remounts the page after scoped health, with a new budget.
      if (action === "activation-prepare" && scope === "publish") {
        held = true;
        return false;
      }
      // Install itself can redeem inline. Only observe an already-dispatched
      // registration. Never issue a second redeem or resume an unsent original.
      if (scope === "install" && action === "reconcile") {
        return sent.has("install") && await recorded() && scope === "install";
      }
      const read = (observations[scope] as string[]).includes(action);
      if (!read && (!(effects[scope] as string[]).includes(action) || sent.has(action))) return false;
      const before = scope;
      if (!await recorded() || scope !== before) return false;
      if (read) return true;
      if (sent.has(action)) return false;
      sent.add(action);
      return true;
    },
  };
}

// Pre-Connect setup observation must obey paired-state, retry, and pre-selection bounds.
export function driverViewAllowsAction(action: string, view: Record<string, any>) {
  if (view.busy !== false || view.registrationRetryRequired !== false ||
      view.installationUnconfirmed !== false) return false;
  if (action === "signing-preflight") {
    return view.selection === null && view.controllerAuthorized === false &&
      view.installationApproved === false && view.enrollment === null;
  }
  if (action !== "reconcile") return true;
  const ops = view.enrollment?.operations;
  return view.enrollmentStep === "settle" && Array.isArray(ops) && ops.length === 1 &&
    ops[0].kind === "registration" && ops[0].state === "dispatched" && !!ops[0].transactionHash;
}
