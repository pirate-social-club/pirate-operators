import { createSignal } from "solid-js";
import { AddDomainPage } from "../setup/setup-pages.tsx";
import { SetupField, SetupAlert } from "../setup/setup-shell.tsx";
import { Actions, Hint, Step, SummaryLine, TextAction } from "./preview-parts.tsx";
import {
  ConnectRecords,
  DomainsPage,
  HandshakeEntry,
  HandshakeRecords,
  type Address,
  type Kind,
  type RecordState,
} from "./domain-pages.tsx";
import { isDomain, type DomainScreen, type Screen } from "./screens.ts";

const checks: Partial<Record<DomainScreen, RecordState>> = {
  "connect-domain-not-found": "missing",
  "connect-domain-mismatch": "mismatch",
  "connect-domain-check-failed": "failed",
  "connect-domain-value-changed": "changed",
  "connect-domain-points-elsewhere": "elsewhere",
  "eth-confirming": "confirming",
  "eth-not-found": "missing",
  "eth-points-elsewhere": "elsewhere",
};

const added: Address[] = [
  { kind: "hns", name: "club.boys", confirmed: false },
  { kind: "web", name: "songs.example.com", confirmed: true },
  { kind: "ens", name: "harbor.eth", confirmed: false },
];

function initialAddresses(screen: Screen): Address[] {
  if (screen === "usernames-need-handshake") return [added[1]];
  if (screen === "domains-added") return added;
  if (screen === "name" || screen === "name-empty" || screen.startsWith("code") || isDomain(screen)) return [];
  return added.map((address) => ({ ...address, confirmed: true }));
}

export function domainDraft(initial: Screen) {
  const [addresses, setAddresses] = createSignal(initialAddresses(initial));
  const [home, setHome] = createSignal(addresses()[0]?.kind);
  const [tld, setTld] = createSignal("boys");
  const [host, setHost] = createSignal("club");
  const [web, setWeb] = createSignal(initial === "add-domain-invalid" ? "songs" : "songs.example.com");
  const [ens, setEns] = createSignal("harbor.eth");
  function add(kind: Kind, name: string, confirmed: boolean) {
    if (!addresses().length) setHome(kind);
    setAddresses((old) => [...old.filter((a) => a.kind !== kind), { kind, name, confirmed }]);
  }
  return { addresses, home, setHome, tld, setTld, host, setHost, web, setWeb, ens, setEns, add };
}

export function DomainPreview(props: {
  screen: DomainScreen;
  draft: ReturnType<typeof domainDraft>;
  go: (s: Screen) => void;
}) {
  const { screen, draft: d, go } = props;
  const back = () => go("domains");
  const [invalid, setInvalid] = createSignal(
    screen === "add-domain-invalid" || screen === "eth-not-registered",
  );
  const [copy, setCopy] = createSignal<"idle" | "copied" | "failed">("idle");
  const state = checks[screen];
  const fqdn = () => d.host() + "." + d.tld();
  const tld = "." + d.tld();
  // Non-operative examples. Never publish, configure or look up a name from Storybook.
  const rows = [
    ["TXT", "verify=8c4a…6ef2"],
    ["NS", "ns1" + tld + "."],
    ["GLUE4", "ns1" + tld + ".   192.0.2.1"],
    ["NS", "ns2" + tld + "."],
    ["GLUE4", "ns2" + tld + ".   192.0.2.2"],
    ["DS", "41712  13  2  5d21ba37…b41fdcc8"],
  ].map(([type, value]) => ({ type, value }));
  const copyAll = async () => {
    try {
      await navigator.clipboard.writeText(rows.map((row) => row.type + " " + row.value).join("\n"));
      setCopy("copied");
    } catch {
      setCopy("failed");
    }
  };
  const view = () => go("handshake-records");
  const copyLabel = () => (copy() === "copied" ? "Copied" : "Copy");
  const feedback = () =>
    copy() === "failed" && <SetupAlert>Couldn’t copy. Copy the records manually.</SetupAlert>;
  switch (screen) {
    case "domains":
    case "domains-added":
      return (
        <DomainsPage
          addresses={d.addresses()}
          home={d.home()}
          makeHome={d.setHome}
          add={(kind) => go(kind === "web" ? "add-domain" : kind === "hns" ? "handshake-home" : "eth-add")}
          next={() =>
            go(d.addresses().some((a) => a.kind === "hns") ? "usernames" : "usernames-need-handshake")
          }
        />
      );
    case "handshake-home":
      return (
        <HandshakeEntry
          tld={d.tld()}
          host={d.host()}
          back={back}
          save={(suffix, host) => {
            d.setTld(suffix);
            d.setHost(host);
            go("verify-home");
          }}
        />
      );
    case "verify-home":
      return (
        <Step
          step="addresses"
          title={`Link ${tld} to your wallet`}
          line={`Connect your wallet to verify ${tld} and control your community.`}
          back={() => go("handshake-home")}
        >
          <SummaryLine label="Home address" value={fqdn()} />
          <Actions label="Get records" next={() => go("connect-home")} />
        </Step>
      );
    case "connect-home":
      return (
        <Step
          step="addresses"
          title={`Connect ${tld}`}
          line={`DNS and signing keys for ${tld} are hosted for you.`}
          back={() => go("verify-home")}
        >
          <SummaryLine value={tld}>
            <div class="flex gap-4">
              <TextAction onClick={view}>View records</TextAction>
              <TextAction onClick={copyAll}>{copyLabel()}</TextAction>
            </div>
          </SummaryLine>
          {feedback()}
          <Hint>Save the full list in your Handshake wallet, then check the records.</Hint>
          <Actions label="Check records" next={() => go("confirm-home")} />
        </Step>
      );
    case "handshake-records":
    case "handshake-record-mismatch": {
      const mismatch = screen === "handshake-record-mismatch";
      return (
        <HandshakeRecords
          tld={d.tld()}
          back={() => go("connect-home")}
          view={view}
          mismatch={mismatch}
          rows={
            mismatch
              ? [
                  ...rows.map((row, i) => ({ ...row, status: i === 2 ? "Doesn’t match" : "Found" })),
                  { type: "NS", value: "ns1.oldhost.net.", status: "Remove" },
                ]
              : rows
          }
          copyState={copy()}
          next={mismatch ? () => go("confirm-home") : copyAll}
        />
      );
    }
    case "confirm-home": {
      const [confirmed, setConfirmed] = createSignal(false);
      return (
        <Step
          step="addresses"
          title="Waiting for Handshake"
          line="This can take a few hours. You can continue setup."
          back={() => go("connect-home")}
        >
          <SummaryLine value={fqdn()}>
            <span class="text-primary-text text-sm" role="status">
              {confirmed() ? "Connected" : "Confirming"}
            </span>
          </SummaryLine>
          <Actions
            label="Continue"
            next={() => {
              d.add("hns", fqdn(), confirmed());
              back();
            }}
          >
            <TextAction onClick={() => setConfirmed(true)}>Check again</TextAction>
          </Actions>
        </Step>
      );
    }
    case "add-domain":
    case "add-domain-invalid":
      return (
        <AddDomainPage
          value={d.web()}
          error={invalid() ? "invalid" : undefined}
          onBack={back}
          onInput={(v) => {
            d.setWeb(v);
            setInvalid(false);
          }}
          onContinue={() =>
            /^[^\s.]+(?:\.[^\s.]+)+$/.test(d.web()) ? go("connect-domain") : setInvalid(true)
          }
        />
      );
    case "eth-add":
    case "eth-not-registered":
      return (
        <Step step="addresses" title="Add an ENS name" back={back}>
          <SetupField
            label="ENS name"
            value={d.ens()}
            onInput={(v) => {
              d.setEns(v);
              setInvalid(false);
            }}
            error={invalid() ? `${d.ens()} isn’t registered. Register it in the ENS app first.` : undefined}
          />
          <Actions label="Continue" next={() => go("eth-connect")} disabled={!d.ens().trim() || invalid()} />
        </Step>
      );
    default: {
      if (screen.startsWith("eth-"))
        return (
          <ConnectRecords
            domain={d.ens()}
            state={state}
            back={() => go("eth-add")}
            records={[
              {
                type: "Content",
                name: d.ens(),
                value: "ipns://k2k4r8jlbi…3cji7m0knh7gn",
                status:
                  state === "confirming"
                    ? "Found"
                    : state === "missing"
                      ? "Not found yet"
                      : state === "elsewhere"
                        ? "Points elsewhere"
                        : undefined,
              },
            ]}
            check={() => {
              if (state !== "confirming") return go("eth-confirming");
              d.add("ens", d.ens(), false);
              back();
            }}
          />
        );
      const found = state && state !== "failed" ? "Found" : undefined;
      // The fixture knows the example.com zone. Never infer the zone from a real hostname.
      const relative = d.web() === "songs.example.com";
      const name = relative ? "songs" : d.web();
      return (
        <ConnectRecords
          domain={d.web()}
          zone={relative ? "example.com" : d.web()}
          state={state}
          back={() => go("add-domain")}
          records={[
            {
              type: "TXT",
              name: "_pirate-challenge." + name,
              value: state === "changed" ? "p3Wn8sTe5Jd1" : "k7Qm2xVp9Lr4",
              status: state === "mismatch" ? "Doesn’t match" : state === "changed" ? "Value changed" : found,
            },
            {
              type: "A",
              name,
              value: "203.0.113.7",
              status:
                state === "missing" ? "Not found yet" : state === "elsewhere" ? "Points elsewhere" : found,
            },
          ]}
          check={() => {
            if (!state) return go("connect-domain-not-found");
            d.add("web", d.web(), true);
            back();
          }}
        />
      );
    }
  }
}
