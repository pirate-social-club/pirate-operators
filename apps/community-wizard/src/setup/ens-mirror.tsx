// Optional additive ENS listener mirror UI for a verified ordinary Web2
// community. The verified Web2 origin stays the canonical home address for
// sign-in and posting; every publish and check is explicitly initiated by the
// operator with zero automatic effects.
import { createEffect, createSignal, Show } from "solid-js";
import type { Web2EnsMirrorView } from "../../server/web2-ens-mirror.ts";
import { Button, TokenETH, cn } from "../design-system.ts";
import {
  ensCheckAlert,
  ensContentValue,
  ensMirrorIsConnected,
  ensRecordStatus,
  ensRenewalAlert,
  ensRowSummary,
  normalizeEnsMirrorName,
} from "./ens-mirror-model.ts";
import { RecordRow } from "./setup-pages.tsx";
import {
  SetupAction,
  SetupAlert,
  SetupField,
  SetupHeading,
  SetupRow,
  SetupShell,
} from "./setup-shell.tsx";

export {
  ensCheckAlert,
  ensContentValue,
  ensMirrorIsConnected,
  ensPublishAlert,
  ensRecordStatus,
  ensRenewalAlert,
  ensRowSummary,
  normalizeEnsMirrorName,
} from "./ens-mirror-model.ts";

export interface EnsMirrorRowProps {
  view: Web2EnsMirrorView;
  onOpen: () => void;
}

/** Optional ENS mirror row under the live verified Web2 address. */
export function EnsMirrorRow(props: EnsMirrorRowProps) {
  const summary = () => ensRowSummary(props.view);
  return (
    <div class="flex flex-col gap-2">
      <SetupRow
        addLabel={summary().actionLabel}
        addText={summary().actionText}
        connected={summary().connected}
        icon={<TokenETH class="size-[22px]" />}
        label={summary().label}
        onAdd={props.onOpen}
        onOpen={summary().connected ? props.onOpen : undefined}
        openLabel={summary().connected ? summary().actionLabel : undefined}
        value={summary().connected ? (props.view.ens ?? undefined) : undefined}
      />
      <Show when={summary().statusLabel}>
        {(status) => (
          <p class="text-sm text-muted-foreground" role="status">
            {status()}
          </p>
        )}
      </Show>
    </div>
  );
}

export interface EnsMirrorPageProps {
  view: Web2EnsMirrorView;
  busy?: boolean;
  publishError?: string;
  onBack: () => void;
  onSelectEns: (ens: string) => void;
  onPublish: (input: {
    confirmPublish: true;
    expectedEns: string;
    expectedRootCid: string;
    expectedCarSha256: string;
  }) => void;
  onCheck: () => void;
  onRefresh: () => void;
}

export function EnsMirrorPage(props: EnsMirrorPageProps) {
  const [ensDraft, setEnsDraft] = createSignal(props.view.ens ?? "");
  const [nameInvalid, setNameInvalid] = createSignal(false);
  const [publishConfirmed, setPublishConfirmed] = createSignal(false);

  const normalizedDraft = () => normalizeEnsMirrorName(ensDraft());
  const ensSaved = () => props.view.ens;
  const hasUnsavedEnsChange = () => {
    const normalized = normalizedDraft();
    return Boolean(normalized && normalized !== ensSaved());
  };
  const hasUnsavedEdit = () => {
    const saved = ensSaved();
    if (!saved) return ensDraft().trim().length > 0;
    const normalized = normalizedDraft();
    return normalized === null || normalized !== saved;
  };
  const checked = () => props.view.checkedListener;
  const published = () => props.view.published;
  const ipns = () => props.view.ipns;
  const contentValue = () => (ipns() ? ensContentValue(ipns()!) : null);
  const checkOutcome = () => props.view.check?.outcome ?? null;
  const recordStatus = () => ensRecordStatus(checkOutcome());
  const checkNotice = () =>
    ensSaved() ? ensCheckAlert(ensSaved()!, checkOutcome()) : undefined;
  const renewalNotice = () => ensRenewalAlert(props.view);

  createEffect(
    () => props.view.ens ?? "",
    (saved) => {
      setEnsDraft(saved);
    },
  );

  createEffect(
    () =>
      [
        ensSaved() ?? "",
        checked()?.rootCid ?? "",
        checked()?.carSha256 ?? "",
        published()?.publishedAt ?? "",
      ].join("|"),
    () => {
      setPublishConfirmed(false);
    },
  );

  function handleSaveEns() {
    const normalized = normalizeEnsMirrorName(ensDraft());
    if (!normalized) {
      setNameInvalid(true);
      return;
    }
    setNameInvalid(false);
    setPublishConfirmed(false);
    props.onSelectEns(normalized);
  }

  function handlePublish() {
    const artifact = checked();
    const savedEns = ensSaved();
    if (
      !artifact ||
      !savedEns ||
      !publishConfirmed() ||
      hasUnsavedEdit() ||
      props.busy
    ) {
      return;
    }
    setPublishConfirmed(false);
    props.onPublish({
      confirmPublish: true,
      expectedEns: savedEns,
      expectedRootCid: artifact.rootCid,
      expectedCarSha256: artifact.carSha256,
    });
  }

  return (
    <SetupShell>
      <SetupHeading
        line={
          props.view.canonicalOrigin
            ? `Optional read-only ENS listener entrance. ${props.view.canonicalOrigin} remains your canonical home address for sign-in and posting.`
            : "Optional read-only ENS listener entrance."
        }
        onBack={props.onBack}
        title="Connect your ENS name"
      />

      <Show when={props.publishError}>
        {(message) => <SetupAlert>{message()}</SetupAlert>}
      </Show>

      <div class="flex flex-col gap-3">
        <SetupField
          error={nameInvalid() ? "Enter an ENS name like harbor.eth." : undefined}
          label="ENS name"
          onInput={(value) => {
            setEnsDraft(value);
            setNameInvalid(false);
            setPublishConfirmed(false);
          }}
          placeholder="harbor.eth"
          value={ensDraft()}
        />
        <div class="flex justify-end">
          <Button
            disabled={
              props.busy ||
              !normalizedDraft() ||
              (!hasUnsavedEnsChange() && Boolean(ensSaved()))
            }
            onClick={handleSaveEns}
            size="sm"
            variant="outline"
          >
            {ensSaved() ? "Update ENS name" : "Save ENS name"}
          </Button>
        </div>
      </div>

      <Show
        when={checked()}
        fallback={
          <SetupAlert>
            No server-verified listener archive is available for this community yet.
          </SetupAlert>
        }
      >
        {(artifact) => (
          <section
            aria-label="Checked listener archive"
            class="flex flex-col gap-3 rounded-lg border border-border px-4 py-3"
          >
            <div class="flex flex-col gap-1 text-sm">
              <p class="text-muted-foreground">Checked listener archive</p>
              <p class="break-all font-mono text-xs">{artifact().rootCid}</p>
              <p class="text-xs text-muted-foreground">
                Commit {artifact().sourceCommit.slice(0, 12)}
              </p>
            </div>

            <Show when={props.view.mirrorAdmission === "admitted"}>
              <p class="text-sm text-success" role="status">
                This listener archive is enabled on your site.
              </p>
            </Show>
            <Show when={props.view.mirrorAdmission === "pending"}>
              <div class="flex flex-col gap-2">
                <SetupAlert>
                  Your site needs to enable this listener archive before visitors
                  can use the ENS mirror. Include archive {artifact().rootCid} in
                  the next signed release update.
                </SetupAlert>
                <Show when={props.view.nextMirrors?.length}>
                  <div class="flex flex-col gap-1 rounded-md bg-muted px-3 py-2 text-xs">
                    <span class="text-muted-foreground">
                      COMMUNITY_MIRRORS_JSON
                    </span>
                    <code class="break-all font-mono text-foreground">
                      {JSON.stringify(props.view.nextMirrors)}
                    </code>
                  </div>
                </Show>
              </div>
            </Show>
            <Show when={props.view.mirrorAdmission === "unavailable"}>
              <SetupAlert>
                Couldn’t check whether your site has enabled this listener archive
                right now.
              </SetupAlert>
            </Show>

            <Show when={renewalNotice()}>
              {(message) => <SetupAlert>{message()}</SetupAlert>}
            </Show>

            <p class="text-xs text-muted-foreground">
              This host keeps IPNS up to date.
            </p>

            <Show when={!props.view.storageReady}>
              <SetupAlert>
                Ask the host operator to configure a dedicated Filebase IPNS
                storage key before publishing the listener archive.
              </SetupAlert>
              <div class="flex justify-end">
                <Button
                  disabled={props.busy}
                  onClick={() => {
                    setPublishConfirmed(false);
                    props.onRefresh();
                  }}
                  size="sm"
                  variant="outline"
                >
                  Refresh IPNS key
                </Button>
              </div>
            </Show>

            <Show when={ensSaved()}>
              <Show when={hasUnsavedEdit()}>
                <p class="text-sm text-muted-foreground" role="status">
                  Save your ENS name change before confirming publish.
                </p>
              </Show>
              <label class="flex items-start gap-2.5 text-sm">
                <input
                  checked={publishConfirmed()}
                  class="mt-1 size-4"
                  disabled={
                    props.busy || !props.view.storageReady || hasUnsavedEdit()
                  }
                  onChange={(event) =>
                    setPublishConfirmed(event.currentTarget.checked)
                  }
                  type="checkbox"
                />
                <span>
                  I confirm publishing this checked listener archive to IPNS for{" "}
                  {ensSaved()}.
                </span>
              </label>
              <div class="flex justify-end">
                <Button
                  disabled={
                    props.busy ||
                    !publishConfirmed() ||
                    !props.view.storageReady ||
                    hasUnsavedEdit()
                  }
                  loading={props.busy}
                  onClick={handlePublish}
                  variant={published() ? "outline" : "default"}
                >
                  {published() ? "Republish listener" : "Publish listener"}
                </Button>
              </div>
            </Show>
          </section>
        )}
      </Show>

      <Show when={contentValue() && ensSaved()}>
        <div class="flex flex-col gap-3">
          <p class="text-sm text-muted-foreground">
            In the ENS app, set Content on {ensSaved()} to this value.
          </p>

          <Show when={checkNotice()}>
            {(message) => <SetupAlert>{message()}</SetupAlert>}
          </Show>
          <Show when={checkOutcome() === "found"}>
            <p
              class={cn(
                "text-sm",
                ensMirrorIsConnected(props.view)
                  ? "text-success"
                  : "text-muted-foreground",
              )}
              role="status"
            >
              {ensMirrorIsConnected(props.view)
                ? "Found. Your ENS name points to this published listener archive."
                : "Found on Ethereum. Finish the pending site update above before visitors use this ENS mirror."}
            </p>
          </Show>

          <section
            aria-label="Content record"
            class={cn(
              "flex flex-col rounded-lg border px-3 py-1",
              recordStatus() && recordStatus() !== "Found"
                ? "border-destructive"
                : "border-border",
            )}
          >
            <RecordRow label="Type" status={recordStatus()} value="Content" />
            <RecordRow label="Name" value={ensSaved()!} />
            <RecordRow copy label="Value" last value={contentValue()!} />
          </section>

          <div class="flex items-center justify-between gap-4 pt-2">
            <a
              class="font-semibold text-primary-text hover:underline"
              href="https://app.ens.domains/"
              rel="noreferrer"
              target="_blank"
            >
              Open ENS app
            </a>
            <SetupAction
              disabled={props.busy}
              label="Check again"
              loading={props.busy}
              onClick={props.onCheck}
            />
          </div>
        </div>
      </Show>
    </SetupShell>
  );
}
