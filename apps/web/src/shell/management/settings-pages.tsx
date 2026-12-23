// Paper Screens/Community/Management, "Launch, phone: Profile, Links,
// ElevenLabs, Storage, Telegram, Hidden posts, Address". Key wording follows
// the setup wizard (apps/community-wizard/src/setup).
import type { JSX } from "@solidjs/web";
import { createSignal, createUniqueId, For, onCleanup, Show } from "solid-js";
import {
  Button,
  CommunityAvatar,
  IconCaretRight,
  Input,
  Textarea,
  TextField,
  TextFieldInput,
  TextFieldLabel,
  buttonVariants,
  cn,
} from "../../design-system.ts";
import { ErrorState } from "../../ui/error-state.tsx";
import {
  shortAddress,
  webAddress,
  type AddressKind,
  type CommunityLink,
  type CommunityProfile,
  type CommunitySettings,
  type ConnectionId,
  type HiddenPost,
  type ProfileDraft,
  type SettingResult,
} from "./community-settings.ts";
import { PageActions } from "./page-actions.tsx";

/** One request at a time, with its sentence when it fails. */
function createRequest(fallback: string) {
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  let running = false;
  return {
    busy,
    error,
    setError,
    /** True once it is done. */
    async run(work: () => SettingResult) {
      if (running) return false;
      running = true;
      setBusy(true);
      setError(null);
      let failed: string | null;
      try {
        failed = await work();
      } catch {
        failed = fallback;
      }
      running = false;
      setBusy(false);
      setError(failed);
      return failed === null;
    },
  };
}

function Alert(props: { message: string | null }) {
  return (
    <Show when={props.message}>
      {(message) => <p role="alert" class="text-destructive-text">{message()}</p>}
    </Show>
  );
}

function Rows(props: { children: JSX.Element }) {
  return <ul class="flex flex-col divide-y divide-border-soft border-b border-border-soft">{props.children}</ul>;
}

function RowText(props: { title: string; detail?: string }) {
  return (
    <span class="flex min-w-0 flex-1 flex-col">
      <span class="truncate font-medium">{props.title}</span>
      <Show when={props.detail}>
        <span class="truncate text-sm text-muted-foreground">{props.detail}</span>
      </Show>
    </span>
  );
}

const rowButton =
  "flex w-full items-center gap-3 py-3.5 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** A chosen picture's preview, released with the page. */
function createPicture() {
  const [picture, setPicture] = createSignal<{ file: File; src: string }>();
  let src: string | undefined;
  onCleanup(() => src && URL.revokeObjectURL(src));
  return {
    picture,
    choose(file: File) {
      if (src) URL.revokeObjectURL(src);
      src = URL.createObjectURL(file);
      setPicture({ file, src });
    },
  };
}

const PICTURE_TYPES = ["image/jpeg", "image/png", "image/webp"];
const PICTURE_BYTES = 10 * 1024 * 1024;

export function ProfilePage(props: {
  readonly communityId: string;
  readonly profile: CommunityProfile;
  readonly onSave: (draft: ProfileDraft) => SettingResult;
}) {
  const id = createUniqueId();
  const [name, setName] = createSignal(props.profile.name);
  const [description, setDescription] = createSignal(props.profile.description);
  const [saved, setSaved] = createSignal(false);
  const cover = createPicture();
  const avatar = createPicture();
  const request = createRequest("Couldn't save. Try again.");
  let coverInput: HTMLInputElement | undefined;
  let avatarInput: HTMLInputElement | undefined;
  const coverSrc = () => cover.picture()?.src ?? props.profile.coverSrc;

  const picker = (
    label: string,
    ref: (element: HTMLInputElement) => void,
    choose: (file: File) => void,
  ) => (
    <input
      ref={ref}
      type="file"
      hidden
      accept={PICTURE_TYPES.join(",")}
      aria-label={label}
      onChange={(event) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (!file) return;
        setSaved(false);
        if (!PICTURE_TYPES.includes(file.type))
          return request.setError("Choose a JPEG, PNG or WebP image.");
        if (file.size > PICTURE_BYTES) return request.setError("Choose an image up to 10 MB.");
        request.setError(null);
        choose(file);
      }}
    />
  );
  async function save() {
    if (!name().trim()) return request.setError("Enter a name.");
    setSaved(false);
    const done = await request.run(() =>
      props.onSave({
        name: name().trim(),
        description: description().trim(),
        ...(cover.picture() ? { cover: cover.picture()!.file } : {}),
        ...(avatar.picture() ? { avatar: avatar.picture()!.file } : {}),
      }),
    );
    if (done) setSaved(true);
  }
  return (
    <form
      class="flex flex-1 flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <button
        type="button"
        aria-label={coverSrc() ? "Change cover photo" : "Add cover photo"}
        class="relative grid aspect-[3/1] w-full place-items-center overflow-hidden rounded-xl border border-border-soft bg-card text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => coverInput?.click()}
      >
        <Show when={coverSrc()} fallback="Add cover photo">
          {(src) => <img src={src()} alt="" class="absolute inset-0 size-full object-cover" />}
        </Show>
      </button>
      <div class="flex items-center gap-4">
        <CommunityAvatar
          class="size-16 shrink-0 text-xl"
          communityId={props.communityId}
          displayName={name().trim() || "Community"}
          avatarSrc={avatar.picture()?.src ?? props.profile.avatarSrc}
        />
        <Button type="button" variant="outline" onClick={() => avatarInput?.click()}>
          Change picture
        </Button>
      </div>
      {picker("Upload cover photo", (element) => (coverInput = element), cover.choose)}
      {picker("Upload picture", (element) => (avatarInput = element), avatar.choose)}
      <TextField
        value={name()}
        onChange={(value) => {
          setName(value);
          setSaved(false);
        }}
      >
        <TextFieldLabel>Name</TextFieldLabel>
        <TextFieldInput maxlength={80} />
      </TextField>
      <div class="flex flex-col gap-1.5">
        <label class="font-medium" for={`${id}-description`}>Description</label>
        <Textarea
          id={`${id}-description`}
          rows={4}
          maxlength={500}
          value={description()}
          onInput={(event) => {
            setDescription(event.currentTarget.value);
            setSaved(false);
          }}
        />
      </div>
      <Alert message={request.error()} />
      <PageActions>
        <Button type="submit" loading={request.busy()}>Save</Button>
        <p role="status" class="self-center text-success">{saved() ? "Saved" : ""}</p>
      </PageActions>
    </form>
  );
}

export function LinksPage(props: {
  readonly links: readonly CommunityLink[];
  readonly onOpen: (link: CommunityLink) => void;
  readonly onAdd: () => void;
}) {
  return (
    <div class="flex flex-1 flex-col gap-5">
      <Show
        when={props.links.length}
        fallback={
          <div class="grid flex-1 place-items-center py-8">
            <ErrorState centered title="No links yet" />
          </div>
        }
      >
        <Rows>
          <For each={props.links}>
            {(link) => (
              <li>
                <button type="button" class={rowButton} onClick={() => props.onOpen(link)}>
                  <RowText title={link.name} detail={shortAddress(link.url)} />
                  <IconCaretRight class="size-5 shrink-0 text-muted-foreground" />
                </button>
              </li>
            )}
          </For>
        </Rows>
      </Show>
      <PageActions>
        <Button variant="outline" onClick={() => props.onAdd()}>Add a link</Button>
      </PageActions>
    </div>
  );
}

export function LinkPage(props: {
  readonly link?: CommunityLink;
  readonly onSave: (link: Omit<CommunityLink, "id"> & { id?: string }) => SettingResult;
  readonly onRemove: (id: string) => SettingResult;
  readonly onDone: () => void;
}) {
  const [name, setName] = createSignal(props.link?.name ?? "");
  const [address, setAddress] = createSignal(props.link?.url ?? "");
  const request = createRequest("Couldn't save. Try again.");
  async function save() {
    const url = webAddress(address());
    if (!name().trim()) return request.setError("Enter a name.");
    if (!url) return request.setError("Enter a web address like harbor.example.");
    if (
      await request.run(() =>
        props.onSave({ ...(props.link ? { id: props.link.id } : {}), name: name().trim(), url }),
      )
    )
      props.onDone();
  }
  return (
    <form
      class="flex flex-1 flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <TextField value={name()} onChange={setName}>
        <TextFieldLabel>Name</TextFieldLabel>
        <TextFieldInput maxlength={40} />
      </TextField>
      <TextField value={address()} onChange={setAddress}>
        <TextFieldLabel>Address</TextFieldLabel>
        <TextFieldInput inputmode="url" autocomplete="off" spellcheck={false} />
      </TextField>
      <Alert message={request.error()} />
      <PageActions>
        <Button type="submit" loading={request.busy()}>Save</Button>
        <Show when={props.link}>
          {(link) => (
            <Button
              type="button"
              variant="ghost"
              class="text-destructive-text"
              disabled={request.busy()}
              onClick={async () => {
                if (await request.run(() => props.onRemove(link().id))) props.onDone();
              }}
            >
              Remove
            </Button>
          )}
        </Show>
      </PageActions>
    </form>
  );
}

const CONNECTIONS = {
  elevenlabs: {
    name: "ElevenLabs",
    detail: "Used for Study and Karaoke",
    check: "Check key",
    replace: "Replace key",
    keyTitle: "Replace ElevenLabs key",
    keyLabel: "ElevenLabs key",
    line: "Create a key with Speech to Text, Forced Alignment and User read.",
    link: { label: "Open ElevenLabs", href: "https://elevenlabs.io/app/developers/api-keys" },
  },
  storage: {
    name: "Filebase",
    detail: "Holds the community's media",
    check: "Check storage",
    replace: "Replace key",
    keyTitle: "Replace Filebase key",
    keyLabel: "Filebase key",
    line: "Copy your bucket's key from Access Keys in Filebase.",
    link: { label: "Open Filebase", href: "https://console.filebase.com/keys" },
  },
  telegram: {
    name: "Bot",
    detail: undefined,
    check: undefined,
    replace: "Replace bot",
    keyTitle: "Connect Telegram",
    keyLabel: "Bot token",
    line: "Create a bot in BotFather and paste its token here.",
    link: { label: "Open BotFather", href: "https://t.me/BotFather" },
  },
} as const;

export const keyPageTitle = (id: ConnectionId) => CONNECTIONS[id].keyTitle;

export function ConnectionPage(props: {
  readonly id: ConnectionId;
  readonly connections: CommunitySettings["connections"];
  readonly onCheck: (id: ConnectionId) => SettingResult;
  readonly onReplace: () => void;
  readonly onDisconnectTelegram: () => SettingResult;
}) {
  const copy = () => CONNECTIONS[props.id];
  const bot = () => (props.id === "telegram" ? props.connections.telegram : undefined);
  const connected = () => Boolean(props.connections[props.id]);
  const [checked, setChecked] = createSignal(false);
  const request = createRequest("Couldn't reach the service. Try again.");
  return (
    <div class="flex flex-col gap-5">
      <Rows>
        <li class="flex items-center gap-3 py-3.5">
          <RowText title={copy().name} detail={copy().detail} />
          <span class={bot() || !connected() ? "text-muted-foreground" : "text-success"}>
            {bot() ?? (connected() ? "Connected" : "Not connected")}
          </span>
        </li>
      </Rows>
      <div class="flex flex-col gap-3 md:flex-row">
        <Show when={bot()}>
          {(username) => (
            <a
              class={cn(buttonVariants({ variant: "outline" }))}
              href={`https://t.me/${username().replace(/^@/, "")}`}
              rel="noreferrer"
              target="_blank"
            >
              Open in Telegram
            </a>
          )}
        </Show>
        <Show when={connected() && copy().check}>
          {(label) => (
            <Button
              variant="outline"
              loading={request.busy()}
              onClick={async () => {
                setChecked(false);
                if (await request.run(() => props.onCheck(props.id))) setChecked(true);
              }}
            >
              {label()}
            </Button>
          )}
        </Show>
        <Button
          variant={connected() ? "outline" : "default"}
          disabled={request.busy()}
          onClick={() => props.onReplace()}
        >
          {connected() ? copy().replace : "Connect"}
        </Button>
        <Show when={bot()}>
          <Button
            variant="ghost"
            class="text-destructive-text"
            loading={request.busy()}
            onClick={() => void request.run(props.onDisconnectTelegram)}
          >
            Disconnect
          </Button>
        </Show>
      </div>
      <p role="status" class="text-success">{checked() ? "Working" : ""}</p>
      <Alert message={request.error()} />
    </div>
  );
}

/** The typed key lives only here: it is cleared as it is sent. */
export function KeyPage(props: {
  readonly id: ConnectionId;
  readonly onSave: (id: ConnectionId, key: string) => SettingResult;
  readonly onDone: () => void;
}) {
  const id = createUniqueId();
  const copy = () => CONNECTIONS[props.id];
  const [key, setKey] = createSignal("");
  const request = createRequest("Couldn't confirm it was saved. Check it before trying again.");
  async function save() {
    const entered = key().trim();
    if (!entered) return request.setError(props.id === "telegram" ? "Enter a bot token." : "Enter a key.");
    setKey("");
    if (await request.run(() => props.onSave(props.id, entered))) props.onDone();
  }
  return (
    <form
      class="flex flex-1 flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <p class="text-muted-foreground">{copy().line}</p>
      <a
        class="self-start font-medium text-primary-text hover:underline"
        href={copy().link.href}
        rel="noreferrer"
        target="_blank"
      >
        {copy().link.label}
      </a>
      <div class="flex flex-col gap-1.5">
        <label class="font-medium" for={id}>{copy().keyLabel}</label>
        <Input
          id={id}
          type="password"
          autocomplete="off"
          spellcheck={false}
          value={key()}
          onInput={(event) => setKey(event.currentTarget.value)}
        />
      </div>
      <Alert message={request.error()} />
      <PageActions>
        <Button type="submit" loading={request.busy()}>Save</Button>
      </PageActions>
    </form>
  );
}

export function AddressPage(props: {
  readonly address: CommunitySettings["address"];
  readonly onOpen: (kind: AddressKind) => void;
}) {
  const names = () =>
    [
      { kind: "ens", label: "ENS", value: props.address.ens },
      { kind: "handshake", label: "Handshake", value: props.address.handshake },
    ] as const;
  return (
    <Rows>
      <li class="flex items-center gap-3 py-3.5">
        <RowText title={props.address.main} detail="Main address" />
        <span class="text-success">Verified</span>
      </li>
      <For each={names()}>
        {(name) => (
          <li>
            <button type="button" class={rowButton} onClick={() => props.onOpen(name.kind)}>
              <RowText title={name.value ?? name.label} detail={name.value ? name.label : "Not added"} />
              <Show when={!name.value}>
                <span class="text-muted-foreground">Add</span>
              </Show>
              <IconCaretRight class="size-5 shrink-0 text-muted-foreground" />
            </button>
          </li>
        )}
      </For>
    </Rows>
  );
}

export function HiddenPostsPage(props: {
  readonly posts: readonly HiddenPost[];
  readonly onRestore: (id: string) => SettingResult;
}) {
  const request = createRequest("Couldn't restore it. Try again.");
  return (
    <Show
      when={props.posts.length}
      fallback={
        <div class="grid flex-1 place-items-center">
          <ErrorState centered title="No hidden posts" />
        </div>
      }
    >
      <Alert message={request.error()} />
      <Rows>
        <For each={props.posts}>
          {(post) => (
            <li class="flex items-center gap-3 py-3">
              <RowText title={post.title} detail={post.detail} />
              <Button
                variant="ghost"
                aria-label={`Restore ${post.title}`}
                disabled={request.busy()}
                onClick={() => void request.run(() => props.onRestore(post.id))}
              >
                Restore
              </Button>
            </li>
          )}
        </For>
      </Rows>
    </Show>
  );
}
