import { createSignal, Show } from "solid-js";
import {
  ActionFooterShell,
  Button,
  MobilePageHeader,
  Modal,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  Type,
} from "../design-system.ts";
import { wordsAttrs } from "../live-status-locale.ts";

/** The copy of the last video is damaged or of another version. It is deleted
 * only after a second press, never by the page itself. */
export function UnreadableVideo(props: {
  readonly dropping: boolean;
  readonly error: string;
  readonly onDrop: () => void;
  readonly onExit: () => void;
}) {
  const [asking, setAsking] = createSignal(false);
  return (
    <ActionFooterShell
      class="bg-background text-foreground"
      fullViewport
      header={<MobilePageHeader class="relative z-10" title="Video" onBackClick={props.onExit} />}
      footer={
        <div class="mx-auto grid w-full max-w-md gap-2">
          <Button class="w-full" disabled={props.dropping} loading={props.dropping} onClick={() => setAsking(true)}>
            Start over
          </Button>
        </div>
      }
    >
      <div class="mx-auto grid w-full max-w-md gap-4 p-4">
        <p role="status">Your last video can’t be opened here.</p>
        <Show when={props.error}>
          <Type role="alert" class="text-destructive-text" {...wordsAttrs(props.error)}>
            {props.error}
          </Type>
        </Show>
      </div>
      <Modal open={asking()} onOpenChange={setAsking}>
        <ModalContent>
          <ModalHeader>
            <ModalTitle>Start over?</ModalTitle>
            <ModalDescription>
              The video saved here is deleted. If it was posted, it stays posted.
            </ModalDescription>
          </ModalHeader>
          <ModalFooter>
            <Button variant="outline" onClick={() => setAsking(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                setAsking(false);
                props.onDrop();
              }}
            >
              Delete video
            </Button>
          </ModalFooter>
        </ModalContent>
      </Modal>
    </ActionFooterShell>
  );
}
