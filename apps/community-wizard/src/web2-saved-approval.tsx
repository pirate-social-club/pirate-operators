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
  const [opening, setOpening] = createSignal<Web2Snapshot>();
  const [waiting, setWaiting] = createSignal(false);
  const [failure, setFailure] = createSignal<Failure | null>(null);
  async function check() {
    setFailure(null);
    let read = false;
    try {
      let current = await api.state();
      read = true;
      if (awaitsOwnerApproval(current.view))
        current = await api.send("signing-preflight", { openerOrigin: window.location.origin }, current);
      setOpening(current);
    } catch (error) {
      if (read && isStaleSafeObserveError(error)) {
        setWaiting(true);
        window.setTimeout(() => void check(), ACTIVATION_OBSERVE_MS);
        return;
      }
      setWaiting(false);
      setFailure(
        isWeb2SessionEnded(error)
          ? { kind: "session-ended" }
          : read
            ? stoppedFailureFromError(error)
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
              />
            )}
          </Show>
        </div>
      }
    >
      {(snapshot) => <Web2Wizard opening={snapshot()} />}
    </Show>
  );
}
