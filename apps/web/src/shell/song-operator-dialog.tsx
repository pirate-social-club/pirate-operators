import { createSignal, onCleanup, onSettled, Show } from "solid-js";
import {
  Button,
  Modal,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  TextField,
  TextFieldInput,
  TextFieldLabel,
  Type,
} from "../design-system.ts";
import type { ShellSongOperator } from "./interfaces.ts";

export type SongOperatorAction = "title" | "withdraw";

/** Mounted for one action on one song. The server decides who may do it. */
export function SongOperatorDialog(props: {
  action: SongOperatorAction;
  postId: string;
  title: string;
  artist?: string;
  operator: ShellSongOperator;
  onClose: () => void;
  onWithdrawn: () => void;
}) {
  const { action, postId, title: original } = props;
  const by = props.artist ?? "";
  const [title, setTitle] = createSignal(original);
  const [artist, setArtist] = createSignal(by);
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal("");
  const [videos, setVideos] = createSignal<number>();
  if (action === "withdraw" && props.operator.videos) {
    const abort = new AbortController();
    onCleanup(() => abort.abort());
    onSettled(() => {
      void props.operator.videos!(postId, abort.signal).then(
        (n) => { if (!abort.signal.aborted && Number.isSafeInteger(n) && n >= 0) setVideos(n); },
        () => {},
      );
    });
  }
  const unchanged = () =>
    action === "title" && (!title().trim() || (title().trim() === original && artist().trim() === by));
  const videosNote = () =>
    videos() === 0 ? ""
      : videos() === 1 ? " 1 member video made with it also leaves this site."
        : videos() ? ` ${videos()} member videos made with it also leave this site.`
          : " Members’ videos made with it also leave this site.";

  async function save() {
    if (pending() || unchanged()) return;
    setPending(true);
    setError("");
    try {
      if (action === "title") await props.operator.retitle(
        postId, title().trim(), artist().trim() === by ? undefined : artist().trim(),
      );
      else await props.operator.withdraw(postId);
    } catch (failure) {
      setError(
        failure instanceof Error && failure.name !== "TypeError"
          ? failure.message
          : "That didn’t work. Try again.",
      );
      setPending(false);
      return;
    }
    props.onClose();
    if (action === "withdraw") props.onWithdrawn();
  }

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open && !pending()) props.onClose();
      }}
    >
      <ModalContent closeButtonDisabled={pending()}>
        <form
          class="contents"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <ModalHeader>
            <ModalTitle>
              {action === "title" ? "Edit song" : "Withdraw song"}
            </ModalTitle>
            {/* What Withdraw does stays while it can be pressed again. */}
            <Show when={!error() || action === "withdraw"}>
              <ModalDescription>
                {action === "title"
                  ? "The publication receipt keeps the original title."
                  : `“${original}” leaves this site.${videosNote()} Open drawings finish and prizes can still be claimed. The public record and independent copies may remain. You can’t undo this.`}
              </ModalDescription>
            </Show>
            <Show when={error()}>
              <Type role="alert" class="text-destructive-text">
                {error()}
              </Type>
            </Show>
          </ModalHeader>
          <Show when={action === "title"}>
            <TextField value={title()} onChange={setTitle}>
              <TextFieldLabel>Title</TextFieldLabel>
              <TextFieldInput maxlength={200} />
            </TextField>
            <TextField value={artist()} onChange={setArtist}>
              <TextFieldLabel>Artist</TextFieldLabel>
              <TextFieldInput maxlength={200} />
            </TextField>
          </Show>
          <ModalFooter>
            <Button
              type="button"
              variant="outline"
              disabled={pending()}
              onClick={() => props.onClose()}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant={action === "title" ? "default" : "destructive"}
              loading={pending()}
              disabled={pending() || unchanged()}
            >
              {action === "title" ? "Save" : "Withdraw"}
            </Button>
          </ModalFooter>
        </form>
      </ModalContent>
    </Modal>
  );
}
