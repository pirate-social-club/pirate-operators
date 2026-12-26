import { createSignal, onSettled, Show } from "solid-js";
import { createWeb2WizardClient, type Web2Snapshot, type Web2WizardView } from "./web2-api.ts";
import { Web2Wizard } from "./web2-wizard.tsx";
import {
  ACTIVATION_OBSERVE_MS,
  isStaleSafeObserveError,
  isWeb2SessionEnded,
  stoppedFailureFromError,
  type StoppedFailureBase,
} from "./setup/setup-failure.ts";
import { StatusPage, WaitPage } from "./setup/setup-states.tsx";

type Failure = StoppedFailureBase | { kind: "session-ended" | "connection-lost" };

/** A saved setup that still needs an owner approval, including one interrupted
 * while the server was preparing it. Its next step runs the server's checks
 * only once, so wait for them here. Once installation is approved or a
 * registration may exist, setup is recovering a real operation and must open
 * without them. */
function awaitsOwnerApproval(view: Web2WizardView) {
  return Boolean(
    (view.activation || view.stateWritersChecked) &&
      !view.installationApproved &&
      !view.registrationRetryRequired &&
      !view.enrollment?.operations.some((op) => op.kind === "registration") &&
      (view.selection || view.communityAddress),
  );
}

/** Opens the Wizard. The server checks the community contracts and its other
 * containers before it creates an approval, but a reloaded page can start at a
 * saved one and would ask the wallet first. Check again before that page can
 * appear. The Wizard opens on the last reply read here, so a load reads state
 * only once. */
export function CheckedWeb2Wizard() {
  const api = createWeb2WizardClient();
  const [opening, setOpening] = createSignal<{ snapshot: Web2Snapshot; editDomain: boolean }>();
  const [clearable, setClearable] = createSignal<Web2Snapshot>();
  const [waiting, setWaiting] = createSignal(false);
  const [failure, setFailure] = createSignal<Failure | null>(null);
  async function check(clear?: Web2Snapshot) {
    setFailure(null);
    setClearable(undefined);
    let current: Web2Snapshot | undefined;
    try {
      // Send the revision that offered Back. Never retry a clear on fresh state.
      current = clear ? await api.send("selection-clear", {}, clear) : await api.state();
      if (awaitsOwnerApproval(current.view))
        current = await api.send("signing-preflight", { openerOrigin: window.location.origin }, current);
      setOpening({ snapshot: current, editDomain: Boolean(clear) });
    } catch (error) {
      if (current && isStaleSafeObserveError(error)) {
        setWaiting(true);
        window.setTimeout(() => void check(), ACTIVATION_OBSERVE_MS);
        return;
      }
      setWaiting(false);
      // A corrected server can still have an unsigned request for the old domain.
      const hostname = current?.view.dns?.serverHostname;
      const pinned = hostname && current?.view.selection?.origin === "https://" + hostname ? hostname : null;
      const stopped = stoppedFailureFromError(error, pinned);
      if (stopped.code === "web2_sign_in_origin_unsupported" && !pinned && current?.view.walletChangeAvailable === true)
        setClearable(current);
      setFailure(
        isWeb2SessionEnded(error)
          ? { kind: "session-ended" }
          : current || clear
            ? stopped
            : { kind: "connection-lost" },
      );
    }
  }
  onSettled(() => {
    void check();
  });
  const stopped = () => {
    const current = failure();
    return current?.kind === "stopped" ? current : undefined;
  };
  return (
    <Show
      when={opening()}
      fallback={
        <div class="web2-setup">
          <Show
            when={failure()}
            fallback={
              <WaitPage kind="resuming" line={waiting() ? "Waiting for network confirmation…" : undefined} />
            }
          >
            {(current) => (
              <StatusPage
                kind={current().kind}
                code={stopped()?.code}
                detail={stopped()?.detail}
                onAction={() => (stopped() ? void check() : window.location.reload())}
                secondaryAction={clearable() ? { label: "Back", onClick: () => void check(clearable()) } : undefined}
              />
            )}
          </Show>
        </div>
      }
    >
      {(opened) => <Web2Wizard opening={opened().snapshot} editDomain={opened().editDomain} />}
    </Show>
  );
}
