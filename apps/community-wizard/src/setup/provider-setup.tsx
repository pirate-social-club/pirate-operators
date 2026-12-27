import { createEffect, createSignal, Show } from "solid-js";
import type { OwnerProviders, Provider } from "../../../web/src/shell/management/provider-access.ts";
import { providerLabel } from "../../../web/src/shell/management/provider-flow.ts";
import { ProviderPage, type ProviderLayout } from "../../../web/src/shell/management/provider-screen.tsx";
import { SettingsGroup, SettingsPage, SettingsRow } from "./settings-page.tsx";
import { SetupHeading, SetupKeyForm, SetupShell } from "./setup-shell.tsx";

// Isolated setup entry. No installed Wizard route supplies these capabilities.
export function ProviderSetup(props: { providers: OwnerProviders; onBack(): void }) {
  const [section, select] = createSignal<Provider>();
  createEffect(() => {
    const name = section();
    return !!name && !props.providers[name];
  }, revoked => { if (revoked) select(undefined); });
  const [genius, setGenius] = providerLabel(() => section() ? undefined : props.providers.genius, () => section() === "genius");
  const [router, setRouter] = providerLabel(() => section() ? undefined : props.providers.openrouter, () => section() === "openrouter");
  const back = () => select(undefined);
  const layout: ProviderLayout = {
    heading: title => <SetupHeading title={title} onBack={back} />,
    entry: form => <SetupKeyForm {...form} onBack={back} secondaryAction={{ label: "Skip", onClick: form.onSkip }} />,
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
