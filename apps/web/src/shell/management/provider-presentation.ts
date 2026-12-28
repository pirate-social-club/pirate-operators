import type { OwnerProviders, Provider, ProviderPort } from "./provider-access.ts";
import type { ProviderSend } from "./provider-http.ts";

// Each catalog supplies its own Solid JSX type. Only the setup controls cross
// the boundary, with the same props checked at both ends.
export interface ProviderSetupProps {
  providers: OwnerProviders;
  onBack(): void;
}

export interface LinkLine {
  before: string;
  link: { label: string; href: string };
  after: string;
}

export interface ProviderLayout<Element> {
  heading(title: string, line?: LinkLine, back?: () => void): Element;
}

export interface ProviderControls<Element> {
  httpProviders: (send: ProviderSend) => Required<OwnerProviders>;
  onProviderRevoked: (section: () => Provider | undefined, providers: () => OwnerProviders, leave: () => void) => void;
  providerLabel: (
    source: () => ProviderPort | undefined, selected: () => boolean,
  ) => readonly [() => string, (text: string) => void];
  ProviderPage: (props: {
    kind: Provider;
    port: ProviderPort;
    onLeave(): void;
    onStatus(value: string): void;
    layout: ProviderLayout<Element>;
  }) => Element;
}
