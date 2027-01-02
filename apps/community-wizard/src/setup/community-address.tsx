import { Button } from "../design-system.ts";
import { createSignal, Show } from "solid-js";
import { normalize } from "viem/ens";
import { canonicalTld } from "../../../../packages/community/shared-identity.ts";
import type { CommunityAddress } from "../../server/web2-hosted-origin.ts";
import { DomainOptions, type Address, type Kind } from "./domain-options.tsx";
import { DOMAIN_STATUSES, type DomainStatus } from "./setup-pages.tsx";
import { SetupAction, SetupField, SetupHeading, SetupShell } from "./setup-shell.tsx";

export type { CommunityAddress };
export type NameKind = CommunityAddress["kind"];

export function entrance(address: CommunityAddress) {
  return address.name;
}

function candidate(kind: NameKind, input: string): CommunityAddress | undefined {
  const raw = input.trim();
  try {
    if (kind === "hns") return { kind, name: canonicalTld(raw.toLowerCase()) };
    const name = normalize(raw);
    if (name.endsWith(".eth") && name.length <= 63) return { kind, name };
  } catch {
    // Syntax only. The host checks control after the wallet connects.
  }
}

export function addressCorrection(code?: string) {
  switch (code) {
    case "web2_verified_domain_selected":
      return "A domain was verified in another window. Check it in Domains.";
    case "web2_community_address_invalid":
      return "Check the spelling of your name in Domains.";
    case "web2_name_verification_invalid":
      return "Couldn’t confirm that this wallet controls the name. Check the wallet, then try again.";
    case "web2_name_clock_skew":
      return "The clocks of this server, the name verifier and the observer differ. Ask the administrator to sync them.";
    case "web2_name_verifier_unavailable":
      return "Couldn’t check the name. Try again later.";
    case "web2_origin_already_reserved":
      return "This name is already reserved. Choose another in Domains.";
    case "web2_origin_issuer_unavailable":
      return "Couldn’t get your web address. Try again.";
    case "web2_origin_allocation_invalid":
      return "Your web address couldn’t be confirmed. Ask the administrator.";
    case "web2_original_selection_changed":
      return "This server already has a community in setup. Reload the page.";
  }
}

export function CommunityDomainsPage(props: {
  kinds: NameKind[];
  dns: boolean;
  verifiedDomain?: string;
  /** Why the verified domain does not lead here yet. */
  domainStatus?: DomainStatus;
  draft?: CommunityAddress;
  notice?: string;
  removeDomain: () => void;
  busy: boolean;
  add: (kind: Kind) => void;
  back: () => void;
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
      <SetupHeading title="Domains" line="Choose one address for your community." error={props.notice} onBack={props.back} />
      <DomainOptions
        rows={rows()}
        addresses={selected()}
        add={props.add}
        render={(address) => (
          <>
            <div class="min-w-0 flex-1 [overflow-wrap:anywhere]">
              <p class="text-base font-semibold">{address.name}</p>
              <p class={address.confirmed && !props.domainStatus ? "text-sm text-success" : "text-sm text-warning"}>
                {!address.confirmed ? "Not verified yet" : props.domainStatus ? DOMAIN_STATUSES[props.domainStatus] : "Connected"}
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
      <form
        class="contents"
        novalidate
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <SetupHeading
          title={ens() ? "Add an ENS name" : "Add a Handshake TLD"}
          onBack={props.back}
        />
        <SetupField
          label={ens() ? "ENS name" : "Handshake TLD"}
          placeholder={ens() ? "sound.eth" : "sound"}
          error={
            invalid()
              ? ens()
                ? "Enter an ENS name like sound.eth."
                : "Enter just the TLD, like sound."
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
            <p class="text-sm text-muted-foreground [overflow-wrap:anywhere]">
              To open club.{address().name}, configure Handshake records separately.
            </p>
          )}
        </Show>
        <SetupAction label="Continue" type="submit" />
      </form>
    </SetupShell>
  );
}
