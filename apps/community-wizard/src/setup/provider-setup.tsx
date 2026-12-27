import type { JSX } from "@solidjs/web";
import { createSignal, Show } from "solid-js";
import type { Provider } from "../../../web/src/shell/management/provider-access.ts";
import type { ProviderLayout, ProviderSetupProps } from "../../../web/src/shell/management/provider-presentation.ts";
import { providerControls } from "./provider-controls.mjs";
import { SettingsGroup, SettingsPage, SettingsRow } from "./settings-page.tsx";
import { SetupHeading, SetupShell } from "./setup-shell.tsx";

const { onProviderRevoked, providerLabel, ProviderPage } = providerControls;

// Isolated setup entry. No installed Wizard route supplies these capabilities.
export function ProviderSetup(props: ProviderSetupProps): JSX.Element {
  const [section, select] = createSignal<Provider>();
  const [genius, setGenius] = providerLabel(() => section() ? undefined : props.providers.genius, () => section() === "genius");
  const [router, setRouter] = providerLabel(() => section() ? undefined : props.providers.openrouter, () => section() === "openrouter");
  const back = () => select(undefined);
  onProviderRevoked(section, () => props.providers, back);
  const layout: ProviderLayout<JSX.Element> = {
    heading: (title, line, cancel) => <SetupHeading title={title} line={line} onBack={cancel ?? back} />,
  };
  return <Show when={section() && props.providers[section()!]} keyed fallback={
    <SettingsPage onBack={props.onBack}>
      <SettingsGroup label="Connections">
        <Show when={props.providers.genius}>
          <SettingsRow name="Genius" value={{ text: genius() }} onOpen={() => select("genius")} />
        </Show>
        <Show when={props.providers.openrouter}>
          <SettingsRow name="OpenRouter" value={{ text: router() }} onOpen={() => select("openrouter")} />
        </Show>
      </SettingsGroup>
    </SettingsPage>
  }>
    {port => <SetupShell>
      <ProviderPage kind={section()!} port={port} layout={layout} onLeave={back}
        onStatus={section() === "genius" ? setGenius : setRouter} />
    </SetupShell>}
  </Show>;
}
