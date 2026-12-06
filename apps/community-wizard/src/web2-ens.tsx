import { createSignal, Show } from "solid-js";
import type { Web2WizardView, Web2ActionView } from "../server/web2-setup.ts";
import type { EnsView } from "../server/web2-ens-setup.ts";

function CopyValue(props: { value: string; label: string }) {
  const [copied, setCopied] = createSignal(false);
  return (
    <span class="copy-field">
      <input readonly value={props.value} aria-label={props.label} onFocus={(e) => e.currentTarget.select()} />
      <button
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(props.value);
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          } catch {
            setCopied(false);
          }
        }}
      >
        {copied() ? "Copied" : "Copy"}
      </button>
    </span>
  );
}

export function Web2EnsSection(props: {
  view: () => (Web2WizardView & Partial<Web2ActionView>) | undefined;
  locked: () => boolean;
  act: (action: "ens-select", input: Record<string, unknown>) => Promise<EnsView | null>;
  draftName?: () => string;
}) {
  const [entryError, setEntryError] = createSignal("");
  let input: HTMLInputElement | undefined;
  const ens = () => props.view()?.ens ?? null;
  const name = () => props.draftName?.().trim() || ens()?.selection?.name || "";

  async function submit(event: Event) {
    event.preventDefault();
    setEntryError("");
    const ensName = input?.value.trim() ?? "";
    if (!name()) {
      setEntryError("Enter a community name first.");
      return;
    }
    if (!ensName) {
      setEntryError("Enter the ENS name, such as name.eth.");
      input?.focus();
      return;
    }
    const result = await props.act("ens-select", { name: name(), ensName });
    if (result === null) return;
  }

  return (
    <section data-testid="ens-section" aria-label="ENS community address">
      <h2>ENS community address</h2>
      <Show when={ens()} fallback={<p role="alert">This installation has no trusted ENS/IPNS assignment.</p>}>
        <p>
          This pilot uses the HTTPS origin and IPNS public name assigned to this
          installation. They are shown for review and cannot be typed in the browser.
        </p>
        <dl>
          <dt>Assigned HTTPS origin</dt>
          <dd><CopyValue value={ens()!.assignedOrigin} label="assigned HTTPS origin" /></dd>
          <dt>Assigned IPNS public name</dt>
          <dd><CopyValue value={ens()!.ipnsName} label="assigned IPNS public name" /></dd>
        </dl>
        <form onSubmit={submit}>
          <label>
            ENS name
            <input
              ref={input}
              type="text"
              autocomplete="off"
              placeholder="name.eth"
              value={ens()?.selection?.inputName ?? ""}
              disabled={props.locked() || ens()?.state === "bound"}
            />
          </label>
          <Show when={entryError()}>
            <p role="alert">{entryError()}</p>
          </Show>
          <button type="submit" disabled={props.locked() || ens()?.state === "bound"}>
            {ens()?.selection ? "Confirm ENS name" : "Use this ENS name"}
          </button>
        </form>
        <Show when={ens()?.selection}>
          <div data-testid="ens-selected">
            <h3>ENS name selected</h3>
            <p>Normalized name: {ens()!.selection!.normalizedName}</p>
            <p>
              The registrar must independently read the real ENS resolver and prove
              its contenthash equals the assigned IPNS public name before enrollment.
            </p>
            <p>Expected contenthash: {ens()!.expectedContenthash}</p>
          </div>
        </Show>
      </Show>
    </section>
  );
}
