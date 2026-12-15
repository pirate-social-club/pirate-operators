// Paper Domains rows shared by the installed Wizard and its design preview.
import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";
import { Button, IconGlobe, IconLink, TokenETH } from "../design-system.ts";

const choices = {
  web: { label: "Web2 domain", hint: "Opens in any browser.", icon: IconGlobe },
  hns: {
    label: "Handshake TLD",
    hint: "Verify a TLD or label.tld for a separate hosted HTTPS address.",
    icon: IconLink,
  },
  ens: {
    label: "ENS name",
    hint: "Verify control for a separate hosted HTTPS address.",
    icon: TokenETH,
  },
};
export type Kind = keyof typeof choices;
export type Address = { kind: Kind; name: string; confirmed: boolean };

export function DomainOptions(props: {
  rows: Kind[];
  addresses: Address[];
  add: (kind: Kind) => void;
  render: (address: Address) => JSX.Element;
}) {
  return (
    <div class="divide-y divide-border-soft rounded-2xl border border-border">
      <For each={props.rows}>
        {(kind) => {
          const choice = choices[kind];
          const Icon = choice.icon;
          return (
            <div class="flex items-center gap-3 px-3 py-4 sm:gap-4 sm:px-5">
              <span class="flex size-10 shrink-0 items-center justify-center rounded-lg bg-secondary">
                <Icon class="size-[22px]" />
              </span>
              <Show
                when={props.addresses.find((a) => a.kind === kind)}
                fallback={
                  <>
                    <div class="min-w-0 flex-1">
                      <p class="text-base font-semibold">{choice.label}</p>
                      <p class="text-sm leading-5 text-muted-foreground">{choice.hint}</p>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      class="border border-border bg-transparent"
                      aria-label={`Add ${choice.label}`}
                      onClick={() => props.add(kind)}
                    >
                      Add
                    </Button>
                  </>
                }
              >
                {(address) => props.render(address())}
              </Show>
            </div>
          );
        }}
      </For>
    </div>
  );
}
