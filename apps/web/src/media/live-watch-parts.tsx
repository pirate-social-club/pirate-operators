// The replay's line and the page's menu (Paper 66I-0).
import { createSignal, For, onCleanup, Show } from "solid-js";
import { cn, IconDotsThree, Sheet, SheetContent, SheetTitle } from "../design-system.ts";

/** 12:36, or 1:02:36 from an hour on. */
export function clock(seconds: number) {
  const whole = Math.max(0, Math.floor(seconds)), pad = (value: number) => String(value).padStart(2, "0");
  const minutes = Math.floor(whole / 60) % 60, hours = Math.floor(whole / 3600);
  return (hours ? `${hours}:${pad(minutes)}` : String(minutes)) + `:${pad(whole % 60)}`;
}

/** Where a replay is. It is taken anywhere in the lowest 24px, by finger, mouse
 * or keyboard. The caller seeks; `onHold` says when a finger has it. */
export function ReplayLine(props: {
  readonly label: string;
  readonly position: number;
  readonly duration: number;
  readonly thick: boolean;
  readonly onHold: (held: boolean) => void;
  readonly onSeek: (seconds: number) => void;
}) {
  let line!: HTMLDivElement;
  let pointer: number | undefined;
  onCleanup(() => { pointer = undefined; });
  const part = () => Math.min(1, Math.max(0, props.position / props.duration)) * 100;
  const at = (event: PointerEvent) => {
    const box = line.getBoundingClientRect();
    return Math.min(1, Math.max(0, (event.clientX - box.left) / (box.width || 1))) * props.duration;
  };
  const release = (event: PointerEvent) => {
    if (event.pointerId !== pointer) return;
    pointer = undefined;
    if (event.type === "pointerup") props.onSeek(at(event));
    props.onHold(false);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const page = Math.max(10, props.duration / 10);
    const to = ({
      ArrowLeft: props.position - 5, ArrowDown: props.position - 5,
      ArrowRight: props.position + 5, ArrowUp: props.position + 5,
      PageDown: props.position - page, PageUp: props.position + page,
      Home: 0, End: props.duration,
    } as Record<string, number>)[event.key];
    if (to === undefined || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    props.onSeek(Math.min(props.duration, Math.max(0, to)));
  };
  return (
    <div
      ref={line}
      role="slider"
      tabindex={0}
      aria-label={props.label}
      aria-valuemin={0}
      aria-valuemax={Math.floor(props.duration)}
      aria-valuenow={Math.min(Math.floor(props.duration), Math.floor(props.position))}
      aria-valuetext={`${clock(props.position)} / ${clock(props.duration)}`}
      class="group absolute inset-x-0 bottom-[env(safe-area-inset-bottom,0px)] z-30 h-6 cursor-pointer touch-none select-none focus-visible:outline-none"
      data-replay-line
      onKeyDown={onKeyDown}
      onPointerDown={(event) => {
        if (event.button !== 0 || pointer !== undefined) return;
        pointer = event.pointerId;
        line.setPointerCapture?.(event.pointerId);
        props.onHold(true);
        props.onSeek(at(event));
      }}
      onPointerMove={(event) => { if (event.pointerId === pointer) props.onSeek(at(event)); }}
      onPointerUp={release}
      onPointerCancel={release}
      onLostPointerCapture={release}
    >
      <div class={cn("absolute inset-x-0 bottom-0 bg-white/25 group-focus-visible:h-1.5", props.thick ? "h-1.5" : "h-[3px]")}>
        <div class="h-full bg-white" style={{ width: `${part()}%` }} />
        <div
          class={cn("absolute top-1/2 size-4 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white group-focus-visible:block group-focus-visible:ring-2 group-focus-visible:ring-ring", !props.thick && "hidden")}
          style={{ left: `clamp(8px, ${part()}%, calc(100% - 8px))` }}
        />
      </div>
    </div>
  );
}

export interface WatchMenuRow {
  readonly label: string;
  readonly run: () => void;
  /** A row that opens another page is a link: a phone never blocks that. */
  readonly href?: string;
}

/** Three dots: a sheet on a phone, a small menu under the button on a computer. */
export function WatchMenu(props: {
  readonly label: string;
  readonly wide: boolean;
  readonly rows: readonly WatchMenuRow[];
  readonly lang: string;
  readonly dir: "ltr" | "rtl";
}) {
  const [open, setOpen] = createSignal(false, { ownedWrite: true });
  let box!: HTMLDivElement;
  let trigger!: HTMLButtonElement;
  const outside = (event: PointerEvent) => {
    if (props.wide && !box.contains(event.target as Node)) setOpen(false);
  };
  document.addEventListener("pointerdown", outside);
  onCleanup(() => document.removeEventListener("pointerdown", outside));
  const rows = () => (
    <For each={props.rows}>
      {(row, index) => {
        const shape = () => cn(
          "flex w-full cursor-pointer items-center text-start text-base leading-6 text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.wide ? "h-11 rounded-md px-3 hover:bg-white/10"
            : index() === 0 ? "h-14 pt-2" : "h-12 border-t border-border-soft",
        );
        const act = () => { setOpen(false); row.run(); };
        return (
          <Show when={row.href} fallback={<button type="button" class={shape()} onClick={act}>{row.label}</button>}>
            {(href) => <a class={shape()} href={href()} target="_blank" rel="noopener noreferrer" onClick={act}>{row.label}</a>}
          </Show>
        );
      }}
    </For>
  );
  return (
    <div
      ref={box}
      class={cn("absolute z-40", props.wide ? "right-3 top-3" : "right-1 top-[calc(env(safe-area-inset-top,0px)+4px)]")}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open() || !props.wide) return;
        event.stopPropagation();
        setOpen(false);
        trigger.focus();
      }}
      onFocusOut={(event) => {
        if (props.wide && event.relatedTarget && !box.contains(event.relatedTarget as Node)) setOpen(false);
      }}
    >
      <button
        ref={trigger}
        type="button"
        aria-label={props.label}
        aria-expanded={open() ? "true" : "false"}
        class={cn(
          "flex cursor-pointer items-center justify-center rounded-full text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          props.wide ? "size-[52px] bg-black/30 hover:bg-black/40" : "size-14",
        )}
        onClick={() => setOpen((value) => !value)}
      >
        <IconDotsThree class={props.wide ? "size-7" : "size-8"} />
      </button>
      <Show when={props.wide && open()}>
        <div lang={props.lang} dir={props.dir} class="absolute right-0 top-[60px] w-[220px] rounded-lg border border-border-soft bg-card p-1">
          {rows()}
        </div>
      </Show>
      <Sheet open={!props.wide && open()} onOpenChange={setOpen}>
        <SheetContent
          side="bottom"
          class="gap-0 border-x-0 border-b-0 border-t border-border bg-background px-5 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] pt-3"
        >
          <SheetTitle class="sr-only">{props.label}</SheetTitle>
          <div class="flex h-11 justify-center">
            <div aria-hidden="true" class="h-1.5 w-12 rounded-full bg-border" />
          </div>
          <div lang={props.lang} dir={props.dir} class="flex flex-col">{rows()}</div>
        </SheetContent>
      </Sheet>
    </div>
  );
}
