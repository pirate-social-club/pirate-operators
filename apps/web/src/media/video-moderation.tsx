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
import {
  liveStatusLocale,
  liveStatusLocaleAttrs,
  type LocaleCode,
} from "../live-status-locale.ts";

export function videoRevokeCopy(
  title: string | null | undefined,
  locale: LocaleCode = liveStatusLocale(),
) {
  if (locale === "ar") {
    const name = title ?? "هذا الفيديو";
    return {
      title: "إزالة الفيديو",
      description: `إزالة «${name}» من هذا المجتمع؟ سيختفي من الخلاصة ولن يمكن تشغيله هنا بعد الآن. قد يبقى السجل العام والنسخ المستقلة. لا يمكنك التراجع عن هذا.`,
      cancel: "إلغاء",
      confirm: "تأكيد الإزالة",
    };
  }
  const name = title ?? "this video";
  return {
    title: "Remove video",
    description: `Remove “${name}” from this community? It will disappear from the feed and can no longer be played here. The public record and independent copies may remain. You can’t undo this.`,
    cancel: "Cancel",
    confirm: "Confirm removal",
  };
}

export interface VideoModerationSession {
  readonly communityId: string;
  readonly mossAddress: string;
  readonly csrf: string;
  readonly authorityKey: string;
  /** The server's answer to who is signed in: this is the community's owner. */
  readonly operator: boolean;
}

/** Display only. POST /api/media/:id/revoke checks fresh controller authority
 * and user ownership boundaries independently on the server. */
async function isStillOperator(wallet: string, signal: AbortSignal, transport: typeof fetch) {
  const response = await transport("/api/session", {
    cache: "no-store",
    credentials: "same-origin",
    redirect: "error",
    signal,
  });
  if (!response.ok) return false;
  const session = (await response.json()) as { mossAddress?: unknown; operator?: unknown };
  return (
    session.operator === true &&
    typeof session.mossAddress === "string" &&
    session.mossAddress.toLowerCase() === wallet.toLowerCase()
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
            key: `${s.authorityKey}|${s.communityId}|${s.mossAddress.toLowerCase()}|${s.operator}`,
            session: s,
          }
        : null;
    },
    (next, prev) => {
      if (next?.key === prev?.key && prev !== undefined) return;
      resetScope();
      setAllowed(next?.session.operator === true);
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
      toast.success("Video removed");
      options.onRevoked(item.id);
      options.onRefresh();
    } catch (cause) {
      if (!current()) return;
      if (cause instanceof MediaHttpError) {
        if (cause.status === 401) {
          setAllowed(false);
          setTarget(null);
          toast.error("You were signed out");
          return;
        }
        if (cause.status === 403) {
          if (cause.code === "csrf_required") {
            setError("This changed. Reload to continue.");
            return;
          }
          const stillController = await isStillOperator(s.mossAddress, signal, transport)
            .catch(() => false);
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
  const locale = () => liveStatusLocale();
  const copy = () => videoRevokeCopy(props.target?.title, locale());
  const attrs = () => (locale() === "ar" ? liveStatusLocaleAttrs("ar") : {});
  return (
    <Modal
      open={Boolean(props.target)}
      onOpenChange={(open) => {
        if (!open && !props.pending) props.onCancel();
      }}
    >
      <ModalContent
        closeButtonDisabled={props.pending}
        dir={locale() === "ar" ? "rtl" : undefined}
      >
        <ModalHeader>
          <ModalTitle {...attrs()}>{copy().title}</ModalTitle>
          <ModalDescription>
            <span {...attrs()}>{copy().description}</span>
          </ModalDescription>
          <Show when={props.error}>
            <Type role="alert" class="text-destructive-text">
              {props.error}
            </Type>
          </Show>
        </ModalHeader>
        <ModalFooter>
          <Button
            variant="outline"
            disabled={props.pending}
            {...attrs()}
            onClick={() => props.onCancel()}
          >
            {copy().cancel}
          </Button>
          <Button
            variant="destructive"
            loading={props.pending}
            disabled={props.pending}
            {...attrs()}
            onClick={() => props.onConfirm()}
          >
            {copy().confirm}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
