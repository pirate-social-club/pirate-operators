// Live-page Filebase storage row: shows the saved observation, checks live
// storage via POST /api/web2/storage-check, and opens the existing storage
// detour to replace the token without exposing secret values.
import { Show } from "solid-js";
import {
  Button,
  IconCheckCircle,
  IconImage,
  IconWarningCircle,
  cn,
} from "../design-system.ts";
import type { Web2MediaStorageView } from "../../server/web2-storage-setup.ts";
import { SetupErrorCode } from "./setup-shell.tsx";
import { storageRowStatus } from "./storage-status.ts";

export interface StorageRowProps {
  media: Web2MediaStorageView;
  busy?: boolean;
  checking?: boolean;
  error?: { message: string; code?: string };
  onCheck?: () => void;
  onReplace?: () => void;
}

export function StorageRow(props: StorageRowProps) {
  const status = () => storageRowStatus(props.media);
  const disabled = () => Boolean(props.busy || props.checking);
  return (
    <section
      aria-label="Filebase storage"
      class="flex flex-col gap-3 rounded-2xl border border-border px-5 py-4"
      data-storage-row=""
    >
      <div class="flex items-center gap-4">
        <span aria-hidden="true" class="flex size-10 shrink-0 items-center justify-center rounded-lg bg-secondary">
          <IconImage class="size-[22px]" />
        </span>
        <div class="min-w-0 flex-1">
          <div class="text-base font-semibold leading-6">Filebase</div>
          <p
            class={cn(
              "text-sm leading-5 [overflow-wrap:anywhere]",
              status().warning ? "text-destructive-text" : "text-muted-foreground",
            )}
          >
            {status().detail}
          </p>
        </div>
        <Show when={status().connected}>
          <IconCheckCircle aria-hidden="true" class="size-6 shrink-0 text-success" />
        </Show>
        <Show when={status().warning}>
          <IconWarningCircle aria-hidden="true" class="size-6 shrink-0 text-destructive-text" />
        </Show>
      </div>
      <Show when={props.error}>
        {(err) => (
          <div class="flex flex-col gap-1">
            <p class="text-sm leading-5 text-destructive-text [overflow-wrap:anywhere]" role="alert">
              {err().message}
            </p>
            <Show when={err().code}>{(code) => <SetupErrorCode code={code()} />}</Show>
          </div>
        )}
      </Show>
      <div class="flex flex-wrap items-center gap-2">
        <Button
          disabled={disabled() || !status().canCheck}
          loading={props.checking}
          onClick={props.onCheck}
          size="sm"
          type="button"
          variant="outline"
        >
          Check storage
        </Button>
        <Button
          disabled={disabled()}
          onClick={props.onReplace}
          size="sm"
          type="button"
          variant="outline"
        >
          Replace token
        </Button>
      </div>
    </section>
  );
}
