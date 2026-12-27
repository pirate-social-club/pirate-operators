import { createEffect, createSignal } from "solid-js";
import { phoneRead } from "../../../../packages/community/member-reads.ts";
import { publicService } from "./member-service.ts";

// An <img> follows redirects automatically. Fetch the pinned path under the
// same guard as the feed, then give the image only the local object URL.
export function createMemberPicture(source: () => string | undefined) {
  if (!publicService) return source;
  const guard = window.pirateAddressGuard;
  if (!guard) return () => undefined;
  const [picture, setPicture] = createSignal<string>();
  createEffect(source, path => {
    setPicture(undefined);
    if (!path || phoneRead(path) !== "image") return;
    const controller = new AbortController();
    const signal = controller.signal;
    let url: string | undefined;
    void guard(fetch, publicService + path, {
      credentials: "omit", mode: "cors", redirect: "error", referrerPolicy: "no-referrer", signal,
    }).then(async response => {
      if (!response.ok) return;
      const blob = await response.blob();
      if (signal.aborted || !/^image\/(jpeg|webp|png)$/i.test(blob.type)) return;
      url = URL.createObjectURL(blob);
      const image = new Image();
      image.crossOrigin = "anonymous";
      image.src = url;
      await image.decode();
      if (!signal.aborted) setPicture(url);
    }).catch(() => { /* Missing pictures leave the normal fallback in place. */ });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  });
  return picture;
}
