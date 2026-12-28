import {
  createEffect,
  createSignal,
  For,
  onCleanup,
  onSettled,
  Show,
} from "solid-js";
import {
  MEDIA_VERSION,
  type OwnerVideoPage,
} from "../../../../packages/community-media/contracts.ts";
import { Button, IconCaretRight, IconPlay, Type } from "../design-system.ts";
import { publicService, publicVideoSource } from "../live/member-service.ts";
import { mediaClient, MediaHttpError } from "./client.ts";

interface OwnerVideoProps {
  authorityKey: string;
  accountId: string;
  csrf: () => string;
  onWithdrawn: (id: string) => void;
  transport?: typeof fetch;
}

export function OwnerVideos(props: OwnerVideoProps) {
  // A new session starts collapsed and never inherits another member's selection.
  return (
    <Show when={props.authorityKey} keyed>
      {(key) => (
        <VideoSection {...props} current={() => props.authorityKey === key} />
      )}
    </Show>
  );
}

function VideoSection(props: OwnerVideoProps & { current: () => boolean }) {
  const [open, setOpen] = createSignal(false);
  const [withdrawing, setWithdrawing] = createSignal(false);
  return (
    <>
      <button
        type="button"
        disabled={withdrawing()}
        aria-expanded={open() ? "true" : "false"}
        class="flex min-h-8 w-full items-center justify-between gap-3 text-start text-base text-foreground hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setOpen((value) => !value)}
      >
        <span>Your videos</span>
        <IconCaretRight
          aria-hidden="true"
          class={`size-4 text-muted-foreground ${open() ? "rotate-90" : "rtl:rotate-180"}`}
        />
      </button>
      <Show when={open()}>
        <VideoList {...props} setWithdrawing={setWithdrawing} />
      </Show>
    </>
  );
}

type Item = OwnerVideoPage["items"][number];

function VideoList(
  props: OwnerVideoProps & {
    current: () => boolean;
    setWithdrawing: (busy: boolean) => void;
  },
) {
  const client = mediaClient(props.csrf, props.transport);
  const controller = new AbortController();
  const { signal } = controller;
  onCleanup(() => controller.abort());
  // Solid can batch signal writes across two clicks in the same turn.
  let pending = false;
  const current = () => !signal.aborted && props.current();
  const [items, setItems] = createSignal<Item[]>([]);
  const [busy, setBusy] = createSignal<"read" | "withdraw" | null>(null);
  const [selected, setSelected] = createSignal("");
  const [error, setError] = createSignal("");
  const [notice, setNotice] = createSignal("");
  const [cursor, setCursor] = createSignal<string | null | undefined>(
    undefined,
  );
  const seen = new Set<string>();
  function report(cause: unknown, fallback: string) {
    if (!current()) return;
    if (
      cause instanceof MediaHttpError &&
      (cause.status === 401 ||
        cause.status === 403 ||
        cause.code === "media_account_changed")
    ) {
      setItems([]);
      setCursor(null);
      setError("You were signed out. Reload and sign in again.");
    } else {
      setError(fallback);
    }
  }

  async function read() {
    if (!current() || pending || cursor() === null) return;
    pending = true;
    setBusy("read");
    setError("");
    try {
      const page = await client.videos(
        props.accountId,
        cursor() ?? undefined,
        signal,
      );
      if (!current()) return;
      if (
        page.version !== MEDIA_VERSION ||
        !Array.isArray(page.items) ||
        page.items.some((item) => !/^[a-f0-9-]{36}$/.test(item.id)) ||
        (page.cursor !== null &&
          (!page.cursor ||
            typeof page.cursor !== "string" ||
            seen.has(page.cursor)))
      ) {
        throw new Error("invalid_video_page");
      }
      if (page.cursor) seen.add(page.cursor);
      setCursor(page.cursor);
      setItems((prior) => [
        ...prior,
        ...page.items.filter(
          (item) => !prior.some((old) => old.id === item.id),
        ),
      ]);
    } catch (cause) {
      report(cause, "Couldn’t load your videos. Try again.");
    } finally {
      pending = false;
      if (current()) setBusy(null);
    }
  }
  onSettled(() => {
    void read();
  });

  function select(id: string) {
    setSelected(id);
    setError("");
    setNotice("");
  }
  async function withdraw(id: string) {
    if (!current() || pending || selected() !== id) return;
    pending = true;
    props.setWithdrawing(true);
    setBusy("withdraw");
    setError("");
    try {
      const receipt = await client.withdraw(id, signal, props.accountId);
      if (!current()) return;
      if (
        receipt.id !== id ||
        receipt.purpose !== "public-feed" ||
        receipt.state !== "withdrawn"
      )
        throw new Error("withdrawal_unconfirmed");
      setItems((before) => before.filter((item) => item.id !== id));
      select("");
      setNotice("Video withdrawn from this community.");
      props.onWithdrawn(id);
    } catch (cause) {
      report(
        cause,
        "Couldn’t confirm it. Try again or reopen Your videos to check.",
      );
    } finally {
      pending = false;
      if (current()) {
        props.setWithdrawing(false);
        setBusy(null);
      }
    }
  }

  return (
    <section aria-label="Your videos" class="flex flex-col gap-3 pt-3">
      <For each={items()}>
        {(video) => (
          <article
            data-owner-video={video.id}
            class="flex min-w-0 flex-col gap-2 rounded-xl bg-muted p-3"
          >
            <Type as="h3" variant="body-strong" class="break-words">
              {video.title || "Video"}
            </Type>
            <Type variant="caption" class="text-muted-foreground">
              {new Date(video.readyAt ?? video.createdAt).toLocaleString()}
              {video.durationMs
                ? ` · ${Math.round(video.durationMs / 1000)} s`
                : ""}
              {video.state === "ready"
                ? ""
                : video.state === "failed"
                  ? " · Upload failed"
                  : video.waiting
                    ? " · Waiting for its turn"
                    : " · In progress"}
            </Type>
            <Show when={video.state === "ready" && video.title !== null}>
              <OwnerVideoPreview id={video.id} title={video.title} />
            </Show>
            <Show
              when={selected() === video.id}
              fallback={
                <Button
                  variant="outline"
                  disabled={!!busy()}
                  onClick={() => select(video.id)}
                >
                  Withdraw
                </Button>
              }
            >
              <Type>
                Withdraw this video? It will disappear from this community. The
                public record and independent copies may remain. You can’t undo
                this.
              </Type>
              <div class="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  disabled={!!busy()}
                  onClick={() => select("")}
                >
                  Cancel
                </Button>
                <Button
                  disabled={!!busy()}
                  onClick={() => void withdraw(video.id)}
                >
                  {busy() === "withdraw"
                    ? "Withdrawing…"
                    : "Confirm withdrawal"}
                </Button>
              </div>
            </Show>
          </article>
        )}
      </For>
      <Show when={notice()}>
        <Type role="status">{notice()}</Type>
      </Show>
      <Show when={error()}>
        <Type role="alert" class="text-destructive-text">
          {error()}
        </Type>
      </Show>
      <Show
        when={!items().length && cursor() === null && !notice() && !error()}
      >
        <Type>No videos to manage.</Type>
      </Show>
      <Show when={cursor() !== null}>
        <Button
          variant="outline"
          disabled={!!busy()}
          onClick={() => void read()}
        >
          {busy() === "read" || (cursor() === undefined && !error())
            ? "Loading…"
            : cursor()
              ? "Load more"
              : "Try again"}
        </Button>
      </Show>
    </section>
  );
}

function OwnerVideoPreview(props: { id: string; title: string | null }) {
  let video: HTMLVideoElement | undefined;
  let source = 0;
  const gated = Boolean(window.pirateMediaWait);
  const [played, setPlayed] = createSignal(false);
  const label = () => props.title || "video";
  const url = () =>
    publicVideoSource({
      id: props.id,
      playbackUrl: `/api/media/${props.id}/playback`,
    });
  const reset = () => {
    if (!video) return;
    const active =
      !video.paused || video.readyState > 0 || video.networkState === 2;
    if (!video.paused) video.pause();
    video.removeAttribute("src");
    if (active) video.load();
  };
  createEffect(url, (_target, previous) => {
    if (previous === undefined) return;
    source++;
    setPlayed(false);
    if (gated) reset();
  });
  onCleanup(() => {
    source++;
    reset();
  });
  const requestPlay = () => {
    if (!video) return;
    video.focus();
    const wait = window.pirateMediaWait;
    if (!wait) {
      setPlayed(true);
      void video.play().catch(() => {});
      return;
    }
    const target = url();
    const current = ++source;
    const start = () => {
      if (!video || current !== source) return;
      if (!video.src || video.error) video.src = target;
      void video.play().then(
        () => {
          if (current === source && video?.src) setPlayed(true);
        },
        () => {
          if (current !== source) return;
          setPlayed(false);
          if (video && video.paused) {
            video.removeAttribute("src");
            video.load();
          }
        },
      );
    };
    const pending = wait(video);
    if (pending) void pending.then(start, () => {});
    else start();
  };
  return (
    <div class="relative overflow-hidden rounded-lg">
      <video
        ref={(element) => {
          video = element;
        }}
        aria-label={`Preview ${label()}`}
        controls={!gated || played()}
        playsinline
        preload="none"
        class="max-h-64 w-full rounded-lg"
        crossorigin={publicService ? "anonymous" : undefined}
        src={gated ? undefined : url()}
        onPlay={() => {
          if (video?.src) setPlayed(true);
        }}
        onError={() => {
          if (!gated) return;
          if (video && !video.paused) video.pause();
          setPlayed(false);
        }}
      />
      <Show when={gated && !played()}>
        <button
          type="button"
          aria-label={`Play ${label()}`}
          class="absolute inset-0 grid place-items-center bg-black/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={requestPlay}
        >
          <span
            aria-hidden="true"
            class="grid size-12 place-items-center rounded-full bg-black/60 text-white"
          >
            <IconPlay class="size-5" />
          </span>
        </button>
      </Show>
    </div>
  );
}
