import type { JSX } from "@solidjs/web";
import { createSignal, Show } from "solid-js";
import type { OwnerProviders, Provider } from "../../../web/src/shell/management/provider-access.ts";
import type { ProviderLayout, ProviderSetupProps } from "../../../web/src/shell/management/provider-presentation.ts";
import { providerControls } from "./provider-controls.mjs";
import { SettingsGroup, SettingsPage, SettingsRow } from "./settings-page.tsx";
import { isArabic, SetupHeading, SetupShell } from "./setup-shell.tsx";

const { onProviderRevoked, providerLabel, ProviderPage } = providerControls;

/** The Genius and OpenRouter rows of Settings and the page behind each. */
export function createProviderSettings(providers: () => OwnerProviders) {
  const [section, select] = createSignal<Provider>();
  const [genius, setGenius] = providerLabel(() => section() ? undefined : providers().genius, () => section() === "genius");
  const [router, setRouter] = providerLabel(() => section() ? undefined : providers().openrouter, () => section() === "openrouter");
  const back = () => { select(undefined); };
  onProviderRevoked(section, providers, back);
  const layout: ProviderLayout<JSX.Element> = {
    heading: (title, line, cancel) => <SetupHeading title={title} line={line} onBack={cancel ?? back} />,
  };
  const port = () => section() && providers()[section()!];
  return {
    opened: () => !!port(),
    Rows: (): JSX.Element => <>
      <Show when={providers().genius}>
        <SettingsRow name="Genius" value={{ text: genius() }} onOpen={() => select("genius")} />
      </Show>
      <Show when={providers().openrouter}>
        <SettingsRow name="OpenRouter" value={{ text: router() }} onOpen={() => select("openrouter")} />
      </Show>
    </>,
    Page: (): JSX.Element => <Show when={port()} keyed>
      {current => <SetupShell dir={isArabic() ? "rtl" : undefined}>
        <ProviderPage kind={section()!} port={current} layout={layout} onLeave={back}
          onStatus={section() === "genius" ? setGenius : setRouter} />
      </SetupShell>}
    </Show>,
  };
}

/** Both connections on their own, for the simulated pages. */
export function ProviderSetup(props: ProviderSetupProps): JSX.Element {
  const settings = createProviderSettings(() => props.providers);
  return <Show when={settings.opened()} fallback={
    <SettingsPage onBack={props.onBack}>
      <SettingsGroup label="Connections"><settings.Rows /></SettingsGroup>
    </SettingsPage>
  }><settings.Page /></Show>;
}
