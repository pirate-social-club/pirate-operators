import { Button } from "../design-system.ts";
import { createSignal, Show } from "solid-js";
import { normalize } from "viem/ens";
import {
  canonicalHostedHnsName,
  isDottedHostedHnsName,
} from "../../../../packages/community/hosted-hns-name.ts";
import type { CommunityAddress } from "../../server/web2-hosted-origin.ts";
import { DomainOptions, type Address, type Kind } from "./domain-options.tsx";
import { SetupAction, SetupField, SetupHeading, SetupShell } from "./setup-shell.tsx";

export type { CommunityAddress };
export type NameKind = CommunityAddress["kind"];

export function entrance(address: CommunityAddress) {
  return address.name;
}

function candidate(kind: NameKind, input: string): CommunityAddress | undefined {
  const raw = input.trim();
  try {
    if (kind === "hns")
      return { kind, name: canonicalHostedHnsName(raw.toLowerCase()) };
    const name = normalize(raw);
    if (name.endsWith(".eth") && name.length <= 63) return { kind, name };
  } catch {
    // Syntax only. The host checks control after the wallet connects.
  }
}

export function addressCorrection(code?: string) {
  switch (code) {
    case "web2_verified_domain_selected":
      return "A domain was verified in another window. Review it in Addresses before continuing.";
    case "web2_community_address_invalid":
      return "Check the spelling of your name in Addresses.";
    case "web2_name_verification_invalid":
      return "Couldn’t verify control of this name. Check that the connected wallet still controls it (for a label.tld Handshake name, publish a DNSSEC-signed TXT record at _pirate-control.<name> set to pirate-hns-controller=<lowercase-wallet-address>) and try again.";
    case "web2_name_clock_skew":
      return "Name check dated in the future. Sync the host, verifier and observer clocks, then retry.";
    case "web2_name_verifier_unavailable":
      return "Couldn’t reach the name verifier. Try again later.";
    case "web2_origin_already_reserved":
      return "This name or installation is already reserved. Choose another name in Addresses or reopen the original installation.";
    case "web2_origin_issuer_unavailable":
      return "Couldn’t reserve the HTTPS address. Try again to resume this reservation.";
    case "web2_origin_allocation_invalid":
      return "The server couldn’t authenticate the reserved HTTPS address. Check the issuer settings and try again.";
    case "web2_original_selection_changed":
      return "This installation already has a selection. Continue with the original address and wallet.";
  }
}

export function CommunityDomainsPage(props: {
  kinds: NameKind[];
  dns: boolean;
  verifiedDomain?: string;
  draft?: CommunityAddress;
  notice?: string;
  removeDomain: () => void;
  busy: boolean;
  add: (kind: Kind) => void;
  next: () => void;
}) {
  const rows = (): Kind[] =>
    props.verifiedDomain ? ["web"] : props.dns ? ["web", ...props.kinds] : props.kinds;
  const selected = (): Address[] => {
    if (props.draft) return [{ kind: props.draft.kind, name: entrance(props.draft), confirmed: false }];
    if (props.verifiedDomain) return [{ kind: "web", name: props.verifiedDomain, confirmed: true }];
    return [];
  };
  return (
    <SetupShell step="addresses">
      <SetupHeading title="Domains" line="Choose one address for your community." />
      <Show when={props.notice}>
        <p class="text-sm leading-5 text-destructive-text" role="alert">{props.notice}</p>
      </Show>
      <DomainOptions
        rows={rows()}
        addresses={selected()}
        add={props.add}
        render={(address) => (
          <>
            <div class="min-w-0 flex-1 [overflow-wrap:anywhere]">
              <p class="text-base font-semibold">{address.name}</p>
              <p class="text-sm text-muted-foreground">
                {address.confirmed ? "Domain control verified" : "Not verified yet"}
              </p>
            </div>
            <button
              type="button"
              class="shrink-0 cursor-pointer text-sm font-medium text-primary-text hover:underline"
              aria-label={`Change ${address.name}`}
              onClick={() => props.add(address.kind)}
            >
              Change
            </button>
          </>
        )}
      />
      <Show when={props.verifiedDomain}>
        <p class="text-sm text-muted-foreground">
          Sign-in, posting and any connected Telegram bot will use this domain.
          To choose a different address type, remove it from setup. Your DNS records stay unchanged.
        </p>
        <Button class="self-start" variant="outline" disabled={props.busy} onClick={props.removeDomain}>
          Remove domain from setup
        </Button>
      </Show>
      <SetupAction disabled={props.busy || !selected().length} label="Continue" onClick={props.next} />
    </SetupShell>
  );
}

export function AddCommunityAddressPage(props: {
  kind: NameKind;
  initial?: string;
  back: () => void;
  save: (address: CommunityAddress) => void;
}) {
  const [value, setValue] = createSignal(props.initial ?? "");
  const [invalid, setInvalid] = createSignal(false);
  const ens = () => props.kind === "ens";
  function save() {
    const address = candidate(props.kind, value());
    if (!address) return setInvalid(true);
    props.save(address);
  }
  return (
    <SetupShell step="addresses">
      <SetupHeading
        title={ens() ? "Add an ENS name" : "Add a Handshake TLD"}
        line="Verify control with your wallet to reserve an HTTPS address for sign-in and posting. This step leaves name records unchanged."
        onBack={props.back}
      />
      <SetupField
        label={ens() ? "ENS name" : "Handshake TLD"}
        placeholder={ens() ? "sound.eth" : "sound or radio.sound"}
        error={
          invalid()
            ? ens()
              ? "Enter an ENS name like sound.eth."
              : "Enter a Handshake TLD like sound or a single-level name like radio.sound."
            : undefined
        }
        value={value()}
        onInput={(input) => {
          setValue(ens() ? input : input.replace(/^\./, ""));
          setInvalid(false);
        }}
      />
      <Show when={!ens() && candidate("hns", value())}>
        {(address) => (
          <div class="space-y-2 text-sm text-muted-foreground [overflow-wrap:anywhere]">
            <p>
              Verifying {address().name} reserves a separate hosted HTTPS address for sign-in and posting. This step makes no Handshake changes; Handshake name resolution and native TLS stay separate.
            </p>
            <Show when={isDottedHostedHnsName(address().name)}>
              <p>
                Before verifying a dotted Handshake name, publish a DNSSEC-signed TXT record at{" "}
                <code class="font-mono text-foreground">_pirate-control.{address().name}</code>{" "}
                with value{" "}
                <code class="font-mono text-foreground">pirate-hns-controller=&lt;lowercase-wallet-address&gt;</code>.
              </p>
            </Show>
          </div>
        )}
      </Show>
      <SetupAction label="Continue" onClick={save} />
    </SetupShell>
  );
}
