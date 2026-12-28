import QRCode from "qrcode";
import { createEffect, createSignal, Show } from "solid-js";
import { danceWatchText } from "./dance-watch-locale.ts";

/** A computer can't record a dance, so it hands this page to a phone. */
export function PhoneHandoff() {
  const [code, setCode] = createSignal<string>();
  createEffect(
    () => location.href,
    (href) => {
      let active = true;
      void QRCode.toDataURL(href, { width: 336, margin: 1 })
        .then((url) => { if (active) setCode(url); })
        .catch(() => { if (active) setCode(undefined); });
      return () => { active = false; };
    },
  );
  return (
    <Show when={code()}>
      {(src) => (
        <div
          data-dance-phone-handoff
          class="flex flex-col items-center gap-2 max-md:mx-auto max-md:rounded-xl max-md:bg-black/70 max-md:p-4 max-md:text-white md:items-start"
        >
          <p class="font-medium max-md:hidden">{danceWatchText("doThisDance")}</p>
          <img
            src={src()}
            width="168"
            height="168"
            alt={danceWatchText("code")}
            class="block size-[116px] rounded-lg bg-white md:size-[168px] md:rounded-2xl md:p-2"
          />
          <p class="max-md:text-sm max-md:font-semibold md:text-muted-foreground">{danceWatchText("scan")}</p>
        </div>
      )}
    </Show>
  );
}
