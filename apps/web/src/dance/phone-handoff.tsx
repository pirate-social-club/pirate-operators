import QRCode from "qrcode";
import { createEffect, createSignal, Show } from "solid-js";

/** A computer can't record a dance, so it hands this page to a phone. */
export function PhoneHandoff() {
  const [code, setCode] = createSignal<string>();
  createEffect(
    () => location.href,
    (href) => {
      let active = true;
      void QRCode.toDataURL(href, { width: 232, margin: 1 })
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
          class="mx-auto flex flex-col items-center gap-3 rounded-xl bg-black/70 p-4 text-white"
        >
          <img
            src={src()}
            width="116"
            height="116"
            alt="QR code to do this dance on your phone"
            class="block size-[116px] rounded-lg bg-white"
          />
          <p class="text-sm font-semibold">Scan with your phone</p>
        </div>
      )}
    </Show>
  );
}
