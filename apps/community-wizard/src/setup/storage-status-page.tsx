// The live community's Filebase storage, opened from Settings: the saved
// observation, a check through POST /api/web2/storage-check, and the existing
// storage detour to replace the token. No secret value is shown.
import { Show } from "solid-js";
import { Button } from "../design-system.ts";
import type { Web2MediaStorageView } from "../../server/web2-storage-setup.ts";
import { SetupAlert, SetupErrorCode, SetupHeading, SetupShell } from "./setup-shell.tsx";
import { storageRowStatus } from "./storage-status.ts";

export interface StorageStatusPageProps {
  media: Web2MediaStorageView;
  busy?: boolean;
  checking?: boolean;
  error?: { message: string; code?: string };
  onBack?: () => void;
  onCheck?: () => void;
  onReplace?: () => void;
}

export function StorageStatusPage(props: StorageStatusPageProps) {
  const status = () => storageRowStatus(props.media);
  const disabled = () => Boolean(props.busy || props.checking);
  return (
    <SetupShell>
      <SetupHeading
        error={status().warning ? status().detail : undefined}
        line={status().detail}
        onBack={props.onBack}
        title="Filebase"
      />
      <Show when={props.error}>
        {(error) => (
          <div class="flex flex-col gap-1">
            <SetupAlert>{error().message}</SetupAlert>
            <Show when={error().code}>{(code) => <SetupErrorCode code={code()} />}</Show>
          </div>
        )}
      </Show>
      <div class="flex flex-wrap justify-end gap-3 pt-2">
        <Button
          class="px-6"
          disabled={disabled() || !status().canCheck}
          loading={props.checking}
          onClick={props.onCheck}
          size="lg"
          variant="outline"
        >
          Check storage
        </Button>
        <Button class="px-6" disabled={disabled()} onClick={props.onReplace} size="lg" variant="outline">
          Replace token
        </Button>
      </div>
    </SetupShell>
  );
}
