// Storybook only. Proposed frames for the community avatar and cover beside
// the name, and the Telegram step showing the suggested bot profile.
// Not yet on the approved Paper board. The installed entry point must never
// import this file. Nothing is uploaded: chosen files stay as local previews.
import { createSignal, onCleanup, Show } from "solid-js";
import {
  COMMUNITY_IMAGE_MAX_BYTES,
  CommunityIdentityCard,
  NameImagesPage,
  type CommunityImageError,
  type CommunityImageKind,
} from "../setup/community-images.tsx";
import { SetupNav, type RailStep } from "../setup/setup-shell.tsx";
import { LaunchTelegram } from "./launch.tsx";
import { Hint } from "./preview-parts.tsx";

export const identityScreens = [
  "name-images",
  "name-images-added",
  "name-image-refused",
  "name-image-too-large",
  "telegram-bot-profile",
  "telegram-bot-profile-initials",
] as const;
export type IdentityScreen = (typeof identityScreens)[number];

const steps: RailStep[] = ["name", "storage", "addresses", "usernames", "speech", "telegram", "approve"];

const svg = (width: number, height: number, body: string) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}">${body}</svg>`,
  )}`;

/** Fixture artwork drawn here; no network or real community imagery. */
export const fixtureAvatar = svg(
  160,
  160,
  `<defs><linearGradient id="a" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1f3b4d"/><stop offset="1" stop-color="#0d1b24"/></linearGradient></defs><rect width="160" height="160" fill="url(#a)"/><circle cx="112" cy="48" r="14" fill="#f4c96b"/><path d="M0 108c26-10 54-10 80 0s54 10 80 0v52H0z" fill="#2f6f7e"/><path d="M0 128c26-8 54-8 80 0s54 8 80 0v32H0z" fill="#4fa3a5"/>`,
);
export const fixtureCover = svg(
  1200,
  400,
  `<defs><linearGradient id="c" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#16263a"/><stop offset="1" stop-color="#3b5873"/></linearGradient></defs><rect width="1200" height="400" fill="url(#c)"/><g fill="#f4c96b"><circle cx="180" cy="250" r="5"/><circle cx="260" cy="236" r="4"/><circle cx="420" cy="258" r="5"/><circle cx="640" cy="240" r="4"/><circle cx="820" cy="252" r="5"/><circle cx="1010" cy="238" r="4"/></g><path d="M0 300c150-24 300-24 450 0s300 24 450 0 300-24 300 0v100H0z" fill="#22465a"/><path d="M0 340c150-18 300-18 450 0s300 18 450 0 300-18 300 0v60H0z" fill="#2f6f7e"/>`,
);

function refusal(file: File): CommunityImageError | undefined {
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) return "type";
  if (file.size > COMMUNITY_IMAGE_MAX_BYTES) return "size";
  return undefined;
}

export function IdentityPreview(props: { start: IdentityScreen }) {
  const initial = props.start;
  const [screen, setScreen] = createSignal<IdentityScreen>(initial);
  const [name, setName] = createSignal("Harbor Lights");
  const [empty, setEmpty] = createSignal(false);
  const [avatar, setAvatar] = createSignal<string | undefined>(
    initial === "name-images-added" || initial === "telegram-bot-profile" ? fixtureAvatar : undefined,
  );
  const [cover, setCover] = createSignal<string | undefined>(
    initial === "name-images-added" || initial === "name-image-too-large" ? fixtureCover : undefined,
  );
  const [error, setError] = createSignal<{ kind: CommunityImageKind; reason: CommunityImageError } | undefined>(
    initial === "name-image-refused"
      ? { kind: "cover", reason: "type" }
      : initial === "name-image-too-large"
        ? { kind: "avatar", reason: "size" }
        : undefined,
  );
  const urls = new Set<string>();
  onCleanup(() => urls.forEach((url) => URL.revokeObjectURL(url)));
  const set = (kind: CommunityImageKind, value: string | undefined) => {
    const previous = kind === "avatar" ? avatar() : cover();
    if (previous && urls.delete(previous)) URL.revokeObjectURL(previous);
    if (kind === "avatar") setAvatar(value);
    else setCover(value);
  };
  const go = (next: IdentityScreen) => {
    setScreen(next);
    window.scrollTo(0, 0);
  };

  function render(key: IdentityScreen) {
    switch (key) {
      case "name-images":
      case "name-images-added":
      case "name-image-refused":
      case "name-image-too-large":
        return (
          <NameImagesPage
            value={name()}
            error={empty() ? "empty" : undefined}
            onInput={(value) => {
              setName(value);
              setEmpty(false);
            }}
            // The real journey continues to Storage; this preview jumps to the Telegram step.
            onContinue={() => (name().trim() ? go("telegram-bot-profile") : setEmpty(true))}
            images={{
              communityId: "harbor-lights",
              avatarSrc: avatar(),
              coverSrc: cover(),
              error: error(),
              onChoose: (kind, file) => {
                const reason = refusal(file);
                setError(reason ? { kind, reason } : undefined);
                if (reason) return;
                const url = URL.createObjectURL(file);
                urls.add(url);
                set(kind, url);
              },
              onRemove: (kind) => {
                setError(undefined);
                set(kind, undefined);
              },
            }}
          />
        );
      case "telegram-bot-profile":
      case "telegram-bot-profile-initials":
        return (
          <LaunchTelegram state="telegram" back={() => go("name-images")} finish={() => {}}>
            <div class="grid gap-2">
              <CommunityIdentityCard
                avatarSrc={avatar()}
                communityId="harbor-lights"
                detail="Bot"
                label="Bot profile"
                name={name().trim() || "Harbor Lights"}
              />
              <Hint>Set your bot photo in BotFather.</Hint>
            </div>
          </LaunchTelegram>
        );
      default:
        return key satisfies never;
    }
  }
  return (
    <SetupNav value={{ steps, labels: { addresses: "Domains" } }}>
      <div class="community-preview">
        <Show when={screen()} keyed>
          {render}
        </Show>
      </div>
    </SetupNav>
  );
}
