import { Show } from "solid-js";
import type { MediaFeedItem } from "../../../../packages/community-media/contracts.ts";
import {
  Button,
  Modal,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  Type,
} from "../design-system.ts";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../live-status-locale.ts";
import { videoClipSummary, videoRevokeCopy } from "./video-moderation.tsx";

export function VideoRevokeDialog(props: {
  target: MediaFeedItem | null;
  authorHandle?: string;
  pending: boolean;
  error: string;
  returnFocus?: () => HTMLElement | undefined;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const locale = () => liveStatusLocale();
  const copy = () => videoRevokeCopy(props.target?.title, locale());
  const clip = () =>
    props.target
      ? videoClipSummary(props.target, props.authorHandle, locale())
      : undefined;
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
        onCloseAutoFocus={(event) => {
          const target = props.returnFocus?.();
          if (!target) return;
          event.preventDefault();
          target.focus({ preventScroll: true });
        }}
      >
        <ModalHeader>
          <ModalTitle {...attrs()}>{copy().title}</ModalTitle>
          <Show when={clip()}>
            {(summary) => (
              <p
                class="text-sm font-medium text-foreground/80"
                data-video-revoke-clip
                dir="auto"
              >
                <span>{summary().title}</span>
                <Show when={summary().detail}>
                  {(detail) => (
                    <span class="font-normal text-muted-foreground">
                      {` · ${detail()}`}
                    </span>
                  )}
                </Show>
              </p>
            )}
          </Show>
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
