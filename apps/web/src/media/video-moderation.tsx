import {
  createEffect,
  createSignal,
  onCleanup,
  Show,
  type Accessor,
} from "solid-js";
import type { MediaFeedItem } from "../../../../packages/community-media/contracts.ts";
import {
  Button,
  Modal,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  toast,
  Type,
} from "../design-system.ts";
import { mediaClient, MediaHttpError } from "./client.ts";

export interface VideoModerationSession {
  readonly communityId: string;
  readonly mossAddress: string;
  readonly csrf: string;
  readonly authorityKey: string;
}

/** Display only. POST /api/media/:id/revoke checks fresh controller authority
 * and user ownership boundaries independently on the server. */
export async function isCommunityController(
  communityId: string,
  wallet: string,
  signal: AbortSignal,
  transport: typeof fetch = fetch,
): Promise<boolean> {
  if (
    typeof wallet !== "string" ||
    !/^0x[0-9a-fA-F]{40}$/.test(wallet) ||
    /^0x0{40}$/.test(wallet)
  )
    return false;
  const response = await transport("/.well-known/pirate-community.json", {
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    signal,
  });
  if (!response.ok) return false;
  const config = (await response.json()) as {
    schema?: unknown;
    communityId?: unknown;
    app?: { origin?: unknown } | null;
    controller?: unknown;
  };
  return (
    typeof config.schema === "string" &&
    /^pirate\.community-config\/[1-4]$/.test(config.schema) &&
    config.communityId === communityId &&
    config.app?.origin === location.origin &&
    typeof config.controller === "string" &&
    config.controller.toLowerCase() === wallet.toLowerCase()
  );
}

export function createVideoModeration(options: {
  session: Accessor<VideoModerationSession | null | undefined>;
  transport?: typeof fetch;
  onRevoked: (id: string) => void;
  onRefresh: () => void;
}) {
  const [allowed, setAllowed] = createSignal(false);
  const [target, setTarget] = createSignal<MediaFeedItem | null>(null);
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal("");
  let activeAbort = new AbortController();
  let generation = 0;
  // Signal updates are batched. Lock synchronously before a second click can dispatch.
  let busy = false;

  const resetScope = () => {
    generation++;
    activeAbort.abort();
    activeAbort = new AbortController();
    busy = false;
    setPending(false);
    setTarget(null);
    setError("");
    setAllowed(false);
  };

  onCleanup(() => {
    generation++;
    activeAbort.abort();
  });

  createEffect(
    () => {
      const s = options.session();
      return s
        ? {
            key: `${s.authorityKey}|${s.communityId}|${s.mossAddress.toLowerCase()}`,
            session: s,
          }
        : null;
    },
    (next, prev) => {
      if (next?.key === prev?.key && prev !== undefined) return;
      resetScope();
      const s = next?.session;
      if (!s) return;
      const scopeGen = generation;
      const { signal } = activeAbort;
      const transport = options.transport ?? fetch;
      void isCommunityController(s.communityId, s.mossAddress, signal, transport)
        .catch(() => false)
        .then((ok) => {
          if (scopeGen === generation && !signal.aborted) setAllowed(ok);
        });
    },
  );

  function requestRevoke(item: MediaFeedItem) {
    if (!allowed() || busy) return;
    setError("");
    setTarget(item);
  }

  function cancel() {
    if (busy) return;
    setTarget(null);
    setError("");
  }

  async function confirm() {
    const item = target();
    const s = options.session();
    if (!allowed() || busy || !item || !s) return;
    const scopeGen = generation;
    const { signal } = activeAbort;
    const current = () => scopeGen === generation && !signal.aborted;
    const transport = options.transport ?? fetch;
    busy = true;
    setPending(true);
    setError("");
    try {
      const client = mediaClient(() => s.csrf, transport);
      await client.revoke(item.id, signal);
      if (!current()) return;
      setTarget(null);
      setError("");
      toast.success("Video removed from this community.");
      options.onRevoked(item.id);
      options.onRefresh();
    } catch (cause) {
      if (!current()) return;
      if (cause instanceof MediaHttpError) {
        if (cause.status === 401) {
          setAllowed(false);
          setTarget(null);
          toast.error("You were signed out. Sign in again to remove videos.");
          return;
        }
        if (cause.status === 403) {
          if (cause.code === "csrf_required") {
            setError("This changed. Reload to continue.");
            return;
          }
          const stillController = await isCommunityController(
            s.communityId,
            s.mossAddress,
            signal,
            transport,
          ).catch(() => false);
          if (!current()) return;
          if (!stillController) {
            setAllowed(false);
            setTarget(null);
            toast.error("You can’t do this.");
            return;
          }
          if (cause.code === "media_review_forbidden") {
            setError(
              "Only another member’s video can be removed here. Withdraw your own videos from Your videos in Settings.",
            );
            return;
          }
          setError("That didn’t work. Refresh the page and try again.");
          return;
        }
        if (cause.status === 404) {
          setTarget(null);
          toast.info("This isn’t here.");
          options.onRefresh();
          return;
        }
      }
      setError("Couldn’t confirm it. Try again or refresh the feed.");
    } finally {
      if (scopeGen === generation) {
        busy = false;
        if (!signal.aborted) setPending(false);
      }
    }
  }

  return {
    allowed,
    target,
    pending,
    error,
    requestRevoke,
    cancel,
    confirm,
  };
}

export function VideoRevokeDialog(props: {
  target: MediaFeedItem | null;
  pending: boolean;
  error: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      open={Boolean(props.target)}
      onOpenChange={(open) => {
        if (!open && !props.pending) props.onCancel();
      }}
    >
      <ModalContent closeButtonDisabled={props.pending}>
        <ModalHeader>
          <ModalTitle>Remove video</ModalTitle>
          <Show
            when={props.error}
            fallback={
              <ModalDescription>
                Remove “{props.target?.title ?? "this video"}” from this community?
                It will disappear from the feed and can no longer be played here.
                You can’t undo this.
              </ModalDescription>
            }
          >
            <Type role="alert" class="text-destructive-text">
              {props.error}
            </Type>
          </Show>
        </ModalHeader>
        <ModalFooter>
          <Button
            variant="outline"
            disabled={props.pending}
            onClick={() => props.onCancel()}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            loading={props.pending}
            disabled={props.pending}
            onClick={() => props.onConfirm()}
          >
            Confirm removal
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
