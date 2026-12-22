// An address to send money to, with its copy button.
import { createSignal, Show } from "solid-js";
import { IconButton, IconCheck, IconCopy } from "../../design-system.ts";

export function CopyValue(props: { readonly label?: string; readonly value: string }) {
  const [copied, setCopied] = createSignal(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(props.value);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }
  return (
    <div class="flex flex-col gap-2 text-start">
      <Show when={props.label}>
        {(label) => <span class="text-sm font-medium text-muted-foreground">{label()}</span>}
      </Show>
      <div class="flex items-center gap-3 rounded-xl border border-border-soft px-4 py-3">
        <span class="min-w-0 flex-1 break-all font-mono text-sm">{props.value}</span>
        <IconButton
          aria-label={copied() ? "Address copied" : "Copy address"}
          variant="ghost"
          class="shrink-0 bg-muted"
          onClick={() => void copy()}
        >
          <Show when={copied()} fallback={<IconCopy class="size-4" />}>
            <IconCheck class="size-4" />
          </Show>
        </IconButton>
      </div>
    </div>
  );
}
