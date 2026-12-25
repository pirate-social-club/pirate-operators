// Media layout helpers + Solid media hooks for the composer, ported from the
// React video-preview-layout.ts, use-keyboard-bottom-offset.ts, and the object
// URL / audio preview hooks inlined in the React composer components.

import { createEffect, createSignal, type Accessor } from "solid-js";

import { extractVideoPosterFrameDataUrl } from "./video-poster.ts";

const portraitAspectRatioMaxWidthClass = "mx-auto w-full max-w-[22rem]";
const defaultAspectRatioMaxWidthClass = "w-full";

function normalizeMediaAspectRatio(
  width: number,
  height: number,
): number | undefined {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return undefined;
  }

  return width / height;
}

function isPortraitMedia(aspectRatio: number | undefined): boolean {
  return typeof aspectRatio === "number" && aspectRatio > 0 && aspectRatio < 1;
}

export function getVideoPreviewFrameClassName(
  aspectRatio: number | undefined,
): string {
  return isPortraitMedia(aspectRatio)
    ? portraitAspectRatioMaxWidthClass
    : defaultAspectRatioMaxWidthClass;
}

export function getVideoPreviewObjectFitClassName(
  aspectRatio: number | undefined,
): string {
  return isPortraitMedia(aspectRatio) ? "object-contain" : "object-cover";
}

export function getMediaAspectRatioStyle(
  aspectRatio: number | undefined,
): { "aspect-ratio": string } | undefined {
  return typeof aspectRatio === "number" && aspectRatio > 0
    ? { "aspect-ratio": String(aspectRatio) }
    : undefined;
}

export function createObjectUrl(
  file: Accessor<File | null | undefined>,
): Accessor<string | undefined> {
  const [objectUrl, setObjectUrl] = createSignal<string | undefined>(
    undefined,
    { ownedWrite: true },
  );

  createEffect(
    () => file(),
    (current) => {
      if (!current || typeof URL.createObjectURL !== "function") {
        setObjectUrl(undefined);
        return;
      }
      const nextUrl = URL.createObjectURL(current);
      setObjectUrl(nextUrl);
      return () => URL.revokeObjectURL(nextUrl);
    },
  );

  return objectUrl;
}

export function createVideoSourceAspectRatio(
  src: Accessor<string | undefined>,
): Accessor<number | undefined> {
  const [aspectRatio, setAspectRatio] = createSignal<number | undefined>(
    undefined,
    { ownedWrite: true },
  );

  createEffect(
    () => src(),
    (current) => {
      setAspectRatio(undefined);
      if (!current || typeof document === "undefined") return;

      const video = document.createElement("video");
      video.preload = "metadata";
      video.src = current;

      const updateAspectRatio = () => {
        setAspectRatio(
          normalizeMediaAspectRatio(video.videoWidth, video.videoHeight),
        );
      };
      const clearAspectRatio = () => {
        setAspectRatio(undefined);
      };

      video.addEventListener("loadedmetadata", updateAspectRatio, {
        once: true,
      });
      video.addEventListener("error", clearAspectRatio, { once: true });
      video.load();

      return () => {
        video.removeEventListener("loadedmetadata", updateAspectRatio);
        video.removeEventListener("error", clearAspectRatio);
        video.removeAttribute("src");
        video.load();
      };
    },
  );

  return aspectRatio;
}

// First-frame poster for the write-step video attachment card.
export function createVideoPosterUrl(
  file: Accessor<File | null | undefined>,
): Accessor<string | undefined> {
  const [posterUrl, setPosterUrl] = createSignal<string | undefined>(
    undefined,
    { ownedWrite: true },
  );

  createEffect(
    () => file(),
    (current) => {
      setPosterUrl(undefined);
      if (!current) return;

      let cancelled = false;
      void extractVideoPosterFrameDataUrl(current, "0")
        .then((poster) => {
          if (!cancelled) setPosterUrl(poster.dataUrl);
        })
        .catch(() => {
          if (!cancelled) setPosterUrl(undefined);
        });

      return () => {
        cancelled = true;
      };
    },
  );

  return posterUrl;
}

// Selected-frame poster for the publish preview. Keeps the last valid frame
// when a new frame cannot be extracted (same as React).
export function createVideoPosterFrameUrl(
  file: Accessor<File | null | undefined>,
  frameSeconds: Accessor<string | undefined>,
): Accessor<string | undefined> {
  const [posterUrl, setPosterUrl] = createSignal<string | undefined>(
    undefined,
    { ownedWrite: true },
  );
  let previousFile: File | null | undefined;

  createEffect(
    () => [file(), frameSeconds()] as const,
    ([current, seconds]) => {
      if (!current) {
        previousFile = null;
        setPosterUrl(undefined);
        return;
      }

      const fileChanged = previousFile !== current;
      previousFile = current;
      if (fileChanged) {
        setPosterUrl(undefined);
      }

      let cancelled = false;
      void extractVideoPosterFrameDataUrl(current, seconds)
        .then((poster) => {
          if (!cancelled) setPosterUrl(poster.dataUrl);
        })
        .catch(() => undefined);

      return () => {
        cancelled = true;
      };
    },
  );

  return posterUrl;
}

export function createKeyboardBottomOffset(): Accessor<number> {
  const [offset, setOffset] = createSignal(0, { ownedWrite: true });

  createEffect(
    () => (typeof window === "undefined" ? null : window.visualViewport),
    (viewport) => {
      if (!viewport) return;
      const activeViewport: VisualViewport = viewport;

      const updateOffset = () => {
        setOffset(
          Math.max(
            0,
            window.innerHeight -
              activeViewport.height -
              activeViewport.offsetTop,
          ),
        );
      };

      updateOffset();
      activeViewport.addEventListener("resize", updateOffset);
      activeViewport.addEventListener("scroll", updateOffset, {
        passive: true,
      });
      return () => {
        activeViewport.removeEventListener("resize", updateOffset);
        activeViewport.removeEventListener("scroll", updateOffset);
      };
    },
  );

  return offset;
}
