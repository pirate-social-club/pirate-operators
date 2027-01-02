// The names page of host setup and of an upgrade. The owner enters a Handshake name, an ENS name,
// both or none, before the server prepares anything to sign.
import { createSignal, For, onSettled, Show } from "solid-js";
import type { HostNamesView } from "../../../packages/community-setup/host-names.ts";
import { web2RequestTimeoutMs } from "../../../packages/community-setup/web2-request-timeout.ts";
import { Button, IconCheckCircle, Type } from "./design-system.ts";
import { isWeb2SessionEnded, safeErrorCode } from "./setup/setup-failure.ts";
import { RecordRow } from "./setup/setup-pages.tsx";
import { SetupAction, SetupAlert, SetupField, SetupHeading, SetupShell } from "./setup/setup-shell.tsx";

interface Snapshot {
  csrf: string;
  view: HostNamesView;
}
export interface HostNamesFailure {
  /** The field it belongs to. Without one it stands at the button. */
  kind?: "hns" | "ens";
  text: string;
}
type Names = Pick<HostNamesView, "hns" | "ens"> | { origins: string[] } | { digest: string };

const MESSAGES: Record<string, HostNamesFailure> = {
  host_names_hns_invalid: { kind: "hns", text: "Enter a full name like club.example-name." },
  host_names_ens_invalid: { kind: "ens", text: "Enter a name like example.eth." },
  host_names_ens_unread: { kind: "ens", text: "Couldn’t read this name. Try again." },
  host_names_ens_key_in_use: { kind: "ens", text: "This name already uses an IPNS key. Ask the administrator of this server to keep it." },
  host_names_ens_content_in_use: { kind: "ens", text: "This name already shows other content. Clear its Content record in the ENS app, or use another name." },
  host_names_changed: { text: "The names changed in another tab. Reload this page." },
};

function failure(error: unknown): HostNamesFailure {
  const code = safeErrorCode((error as { code?: unknown } | null)?.code);
  if (code) return MESSAGES[code] ?? { text: "Couldn’t save the names. Try again." };
  if (isWeb2SessionEnded(error)) return { text: "This session ended. Ask the administrator of this server for a new link." };
  return { text: "Lost connection to your server. Reconnect, then reload this page." };
}

async function call(path: "state" | "save" | "finish", csrf?: string, body?: Names): Promise<Snapshot> {
  const response = await fetch("/api/names/" + path, {
    method: body ? "POST" : "GET",
    credentials: "same-origin",
    cache: "no-store",
    signal: AbortSignal.timeout(web2RequestTimeoutMs(body ? "POST" : "GET", "/api/names/" + path)),
    ...(body
      ? { headers: { "Content-Type": "application/json", "X-Wizard-Token": csrf! }, body: JSON.stringify(body) }
      : {}),
  });
  const value = await response.json();
  if (!response.ok) throw Object.assign(new Error(String(value?.error)), { status: response.status, code: value?.code });
  if (value?.view?.schema !== "pirate.web2-host-names-view/1") throw new Error("incompatible names view");
  return value;
}

export function ChooseNamesPage(props: {
  view: HostNamesView;
  hns: string;
  ens: string;
  failure?: HostNamesFailure;
  busy?: boolean;
  onHns?: (value: string) => void;
  onEns?: (value: string) => void;
  onSave?: () => void;
}) {
  const wrong = (kind: "hns" | "ens") => (props.failure?.kind === kind ? props.failure.text : undefined);
  return (
    <SetupShell>
      <form
        class="contents"
        novalidate
        onSubmit={(event) => {
          event.preventDefault();
          if (!props.busy) props.onSave?.();
        }}
      >
        <SetupHeading line={props.view.upgrade ? "Optional. The upgrade adds them." : "Optional. After setup, a name can only be added with a new release."} title="Add names" />
        <Show when={props.view.offer.includes("hns")}>
          <div class="flex flex-col gap-2">
            <SetupField
              disabled={props.busy}
              error={wrong("hns")}
              label="Handshake name"
              onInput={props.onHns}
              optional
              placeholder="club.example-name"
              value={props.hns}
            />
            <p class="text-sm leading-5 text-muted-foreground [overflow-wrap:anywhere]">Sends visitors to {props.view.hostname}.</p>
          </div>
        </Show>
        <Show when={props.view.offer.includes("ens")}>
          <div class="flex flex-col gap-2">
            <SetupField
              disabled={props.busy}
              error={wrong("ens")}
              label="ENS name"
              onInput={props.onEns}
              optional
              placeholder="example.eth"
              value={props.ens}
            />
            <p class="text-sm leading-5 text-muted-foreground">Opens a page for listening.</p>
          </div>
        </Show>
        <Show when={props.failure && !props.failure.kind}>
          <SetupAlert>{props.failure!.text}</SetupAlert>
        </Show>
        <SetupAction
          label={props.hns.trim() || props.ens.trim() ? "Save" : "Continue without names"}
          loading={props.busy}
          type="submit"
        />
      </form>
    </SetupShell>
  );
}

export function SavedNamesPage(props: {
  view: HostNamesView;
  failure?: HostNamesFailure;
  busy?: boolean;
  onChange?: () => void;
  onFinish?: () => void;
}) {
  const done = () => props.view.state === "done";
  return (
    <SetupShell>
      <SetupHeading
        line={props.view.hns || props.view.ens ? undefined : "No names chosen."}
        title={done() ? "Names saved" : "Check your names"}
      />
      <Show when={props.view.hns}>
        {(name) => (
          <section aria-label="Handshake name" class="flex flex-col gap-3">
            <Type as="h2" class="text-lg leading-6 [overflow-wrap:anywhere]" variant="h2">{name()}</Type>
            <p class="text-base leading-6 [overflow-wrap:anywhere]">Add these records where you manage {name()}.</p>
            <For each={props.view.records}>
              {(record) => (
                <div class="flex flex-col rounded-lg border border-border px-3 py-1">
                  <RecordRow label="Type" value={record.type} />
                  <RecordRow copy label="Name" value={record.at} wrap />
                  <RecordRow copy label="Value" last value={record.value} />
                </div>
              )}
            </For>
            <Show when={props.view.portsClosed}>
              <SetupAlert>Ask the administrator of this server to open the low ports. {props.view.upgrade ? "The upgrade" : "Setup"} stops until then.</SetupAlert>
            </Show>
          </section>
        )}
      </Show>
      <Show when={props.view.ens}>
        {(name) => (
          <section aria-label="ENS name" class="flex flex-col gap-3">
            <Type as="h2" class="text-lg leading-6 [overflow-wrap:anywhere]" variant="h2">{name()}</Type>
            <p class="text-base leading-6">
              {props.view.upgrade ? "After the upgrade" : "Once your community is online"}, publish this name from Settings in this setup. You then get the Content value to set in the ENS app.
            </p>
          </section>
        )}
      </Show>
      <Show when={props.failure}>{(shown) => <SetupAlert>{shown().text}</SetupAlert>}</Show>
      <Show
        when={!done()}
        fallback={
          <p class="flex items-center gap-2 text-base leading-6" role="status">
            <IconCheckCircle class="size-5 shrink-0 text-success" />
            You can close this page.
          </p>
        }
      >
        <div class="flex flex-wrap justify-end gap-3 pt-2">
          <Button class="px-7" disabled={props.busy} onClick={props.onChange} size="lg" variant="outline">
            Change
          </Button>
          <Button class="px-7" loading={props.busy} onClick={props.onFinish} size="lg">
            Finish
          </Button>
        </div>
      </Show>
    </SetupShell>
  );
}

function MemberAddresses(props: {
  view: HostNamesView;
  member: NonNullable<HostNamesView["member"]>;
  failure?: HostNamesFailure;
  busy: boolean;
  editing: boolean;
  onChange: () => void;
  send: (path: "save" | "finish", names: Names) => void;
}) {
  const [native, setNative] = createSignal(props.member.origins.includes(props.member.native));
  const [gateway, setGateway] = createSignal(props.member.origins.includes(props.member.gateway));
  const choose = () => props.editing || props.view.state === "choose";
  return (
    <SetupShell>
      <SetupHeading title={choose() ? "Choose member addresses" : "Member addresses"}
        line="These pages will be able to connect to your community from a phone." />
      <RecordRow label="Site" wrap value={"https://" + props.view.hostname} />
      <RecordRow label="Server" value={props.member.ipv4} />
      <Show when={props.failure}>{(error) => <SetupAlert>{error().text}</SetupAlert>}</Show>
      <Show when={choose()} fallback={
        <>
          <For each={props.member.origins}>{(origin) => <p class="break-all">{origin}</p>}</For>
          <RecordRow label="Release" wrap value={props.member.version} />
          <RecordRow label="Site ID" wrap value={props.member.communityId} />
          <RecordRow label="Digest" wrap value={props.member.digest!} />
          <Show when={props.view.state !== "done"} fallback={<p role="status">You can close this page.</p>}>
            <div class="flex flex-wrap justify-end gap-3">
              <Button disabled={props.busy} onClick={props.onChange} variant="outline">Change</Button>
              <Button loading={props.busy} onClick={() => props.send("finish", { digest: props.member.digest! })}>
                Approve addresses
              </Button>
            </div>
          </Show>
        </>
      }>
        <label class="flex gap-2 break-all">
          <input type="checkbox" checked={native()} disabled={props.busy} onChange={e => setNative(e.currentTarget.checked)} />
          {props.member.native}
        </label>
        <p>Allow this gateway too only if you trust it to serve the member page.</p>
        <label class="flex gap-2 break-all">
          <input type="checkbox" checked={gateway()} disabled={props.busy} onChange={e => setGateway(e.currentTarget.checked)} />
          {props.member.gateway}
        </label>
        <Button disabled={!native()} loading={props.busy} onClick={() => {
          props.send("save", { origins: [props.member.native, ...(gateway() ? [props.member.gateway] : [])] });
        }}>Review addresses</Button>
      </Show>
    </SetupShell>
  );
}

export function HostNames() {
  const [snapshot, setSnapshot] = createSignal<Snapshot>();
  const [hns, setHns] = createSignal("");
  const [ens, setEns] = createSignal("");
  const [editing, setEditing] = createSignal(false);
  const [shown, setShown] = createSignal<HostNamesFailure>();
  const [busy, setBusy] = createSignal(false);
  onSettled(() => {
    void call("state").then(
      (value) => {
        setHns(value.view.hns ?? "");
        setEns(value.view.ens ?? "");
        setSnapshot(value);
      },
      (error) => setShown(failure(error)),
    );
  });
  const send = (path: "save" | "finish", names: Names) => {
    const current = snapshot();
    if (!current || busy()) return;
    setBusy(true);
    setShown(undefined);
    void call(path, current.csrf, names)
      .then((value) => {
        setSnapshot(value);
        setEditing(false);
      })
      .catch((error) => setShown(failure(error)))
      .finally(() => setBusy(false));
  };
  return (
    <Show
      when={snapshot()}
      fallback={
        <SetupShell>
          <Show when={shown()} fallback={<p role="status">Opening…</p>}>
            {(error) => <SetupAlert>{error().text}</SetupAlert>}
          </Show>
        </SetupShell>
      }
    >
      {(current) => (
        <Show when={current().view.member} fallback={
          <Show
            when={current().view.state === "choose" || editing()}
            fallback={
              <SavedNamesPage
                busy={busy()}
                failure={shown()}
                onChange={() => {
                  setShown(undefined);
                  setEditing(true);
                }}
                onFinish={() => send("finish", { hns: current().view.hns, ens: current().view.ens })}
                view={current().view}
              />
            }
          >
            <ChooseNamesPage
              busy={busy()}
              ens={ens()}
              failure={shown()}
              hns={hns()}
              onEns={setEns}
              onHns={setHns}
              onSave={() => send("save", { hns: hns().trim() || null, ens: ens().trim() || null })}
              view={current().view}
            />
          </Show>
        }>
          {(member) => <MemberAddresses view={current().view} member={member()} busy={busy()} failure={shown()}
            editing={editing()} onChange={() => { setShown(undefined); setEditing(true); }} send={send} />}
        </Show>
      )}
    </Show>
  );
}
