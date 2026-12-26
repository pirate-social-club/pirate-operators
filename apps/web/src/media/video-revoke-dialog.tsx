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

export function VideoRevokeDialog(props: {
  target: MediaFeedItem | null;
  pending: boolean;
  error: string;
  returnFocus?: () => HTMLElement | undefined;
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
      <ModalContent
        closeButtonDisabled={props.pending}
        onCloseAutoFocus={(event) => {
          const target = props.returnFocus?.();
          if (!target) return;
          event.preventDefault();
          target.focus({ preventScroll: true });
        }}
      >
        <ModalHeader>
          <ModalTitle>Remove video</ModalTitle>
          <ModalDescription>
            Remove “{props.target?.title ?? "this video"}” from this community?
            It will disappear from the feed and can no longer be played here.
            You can’t undo this.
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
