// The live community's Filebase storage, opened from Settings: the saved
// observation, a check through POST /api/web2/storage-check, and the existing
// storage detour to replace the key. No secret value is shown.
import { For, Show } from "solid-js";
import { Button } from "../design-system.ts";
import type { StorageDeclineReason, Web2MediaStorageView } from "../../server/web2-storage-setup.ts";
import { isArabic, SetupAlert, SetupErrorCode, SetupHeading, SetupShell } from "./setup-shell.tsx";
import { storageRowStatus } from "./storage-status.ts";

export interface StorageStatusPageProps {
  media: Web2MediaStorageView;
  reason?: StorageDeclineReason;
  busy?: boolean;
  checking?: boolean;
  error?: { message: string; code?: string };
  onBack?: () => void;
  onCheck?: () => void;
  onReplace?: () => void;
}

export function StorageStatusPage(props: StorageStatusPageProps) {
  const status = () => storageRowStatus(props.media, props.reason, isArabic());
  /** Only another key helps then. */
  const refused = () =>
    props.media.state === "saved" &&
    props.media.observation?.outcome === "declined" &&
    props.reason !== "plan-full";
  const disabled = () => Boolean(props.busy || props.checking);
  return (
    <SetupShell>
      <SetupHeading
        error={(refused() ? undefined : props.error?.message) ?? (status().warning ? status().detail : undefined)}
        line={status().detail}
        onBack={props.onBack}
        title="Storage"
      />
      <Show when={props.media.pendingRemovals?.length}>
        <SetupAlert>These files may still be stored. Check the original bucket.</SetupAlert>
        <ul class="break-all"><For each={props.media.pendingRemovals}>{uri => <li>{uri}</li>}</For></ul>
      </Show>
      {/* A failed check does not take back that the key was refused. */}
      <Show when={refused() && props.error}>{(error) => <SetupAlert>{error().message}</SetupAlert>}</Show>
      <Show when={props.error?.code}>{(code) => <SetupErrorCode code={code()} />}</Show>
      <div class="flex flex-wrap justify-end gap-3 pt-2">
        <Button
          class="px-6"
          disabled={disabled() || !status().canCheck}
          loading={props.checking}
          onClick={props.onCheck}
          size="lg"
          variant="outline"
        >
          Check again
        </Button>
        <Button
          class="px-6"
          disabled={disabled()}
          onClick={props.onReplace}
          size="lg"
          variant={refused() ? "default" : "outline"}
        >
          Replace key
        </Button>
      </div>
    </SetupShell>
  );
}
