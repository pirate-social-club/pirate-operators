// Current Root shell, not the historical whole-file wizard entry.
import { createSignal, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { LinuxWizard } from "./linux-wizard.tsx";
import { CheckedWeb2Wizard } from "./web2-saved-approval.tsx";
import { isLinuxTransportError, linuxRequest, type LinuxSnapshot } from "./linux-api.ts";
import { isWeb2SessionEnded } from "./setup/setup-failure.ts";
import { HostNames } from "./host-names.tsx";
import { StatusPage } from "./setup/setup-states.tsx";
import { UpgradeApproval } from "./upgrade-approval.tsx";

type EntryMode = "linux" | "cloudflare" | "linux-web2";
type EntryRecovery = "session-ended" | "connection-lost";

function requestedMode(): EntryMode | null {
  const value = new URL(window.location.href).searchParams.get("setup");
  return value === "linux" || value === "cloudflare" || value === "linux-web2" ? value : null;
}

export function WizardEntry(props: { cloudflare: () => JSX.Element }) {
  // Its own runner serves this page, and that runner has no setup to show.
  if (new URL(window.location.href).searchParams.get("setup") === "web2-upgrade") return <UpgradeApproval />;
  if (new URL(window.location.href).searchParams.get("setup") === "web2-names") return <HostNames />;
  const requested = requestedMode();
  const [view, setView] = createSignal<LinuxSnapshot>();
  const [error, setError] = createSignal("");
  const [recovery, setRecovery] = createSignal<EntryRecovery | null>(null);
  const [mode, setMode] = createSignal<EntryMode | undefined>(
    requested === "linux-web2" ? "linux-web2" : undefined,
  );
  onSettled(() => {
    if (requested === "linux-web2") return;
    void (async () => {
      // Authentication/transport errors are not an unavailable capability and
      // never silently select another application/authentication flow.
      const state = await linuxRequest();
      setView(state);
      setMode(
        requested ?? (state.web2Available ? "linux-web2" : state.available ? "linux" : "cloudflare"),
      );
    })().catch((e) => {
      if (isWeb2SessionEnded(e)) {
        setRecovery("session-ended");
        return;
      }
      if (isLinuxTransportError(e)) {
        setRecovery("connection-lost");
        return;
      }
      setError(
        e instanceof Error
          ? e.message
          : "Reconnect to the original authenticated setup runner.",
      );
    });
  });
  return (
    <>
      <Show when={mode() !== "linux-web2" && !recovery()}>
        <nav class="wizard-modes" aria-label="Hosting setup">
          <a href="/?setup=linux-web2" aria-current={mode() === "linux-web2" ? "page" : undefined}>
            HTTPS community
          </a>
          <a href="/?setup=linux" aria-current={mode() === "linux" ? "page" : undefined}>
            Linux / existing VPS
          </a>
          <a href="/?setup=cloudflare" aria-current={mode() === "cloudflare" ? "page" : undefined}>
            Cloudflare setup
          </a>
        </nav>
      </Show>
      <Show when={recovery()}>
        {(kind) => (
          <div class="web2-setup">
            <StatusPage kind={kind()} onAction={() => window.location.reload()} />
          </div>
        )}
      </Show>
      <Show when={!recovery() && error()}>
        <div class="wizard-entry-message alert" role="alert">
          {error()} Reload the original paired runner to recover.
        </div>
      </Show>
      <Show
        when={!recovery() && !error() && mode()}
        fallback={
          !recovery() && !error() ? (
            <p class="wizard-entry-message" role="status">
              Connecting to the setup runner…
            </p>
          ) : undefined
        }
      >
        <Show
          when={mode() === "linux-web2"}
          fallback={
            <Show
              when={mode() === "linux"}
              fallback={
                <Show
                  when={view()?.legacyAvailable}
                  fallback={
                    <p class="wizard-entry-message" role="status">
                      This authenticated Linux runner does not mount Cloudflare setup. Its existing operator command remains separate.
                    </p>
                  }
                >
                  {props.cloudflare()}
                </Show>
              }
            >
              <div class="linux-setup">
                <LinuxWizard />
              </div>
            </Show>
          }
        >
          <CheckedWeb2Wizard />
        </Show>
      </Show>
    </>
  );
}
