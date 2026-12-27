import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { untrack } from "solid-js";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import {
  CommunityComposerHost,
  type ComposerUnavailableState,
} from "./community-host.tsx";
import { inArabic } from "../../test/story-language.ts";
import { createCommunityComposerScope } from "./community-composer-scope.ts";
import {
  browser,
  hostContext,
  mp3,
  service,
} from "./community-song.fixtures.ts";

const meta = {
  title: "Community/Flows/Song composer",
  tags: ["flow"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "The real CommunityComposerHost, over a stand-in song service and saved storage, matching Paper Flows/Posts/Song launch (node ZTS-0): the one-page form with a long title and long lyrics, its cover art, uploading, each state a saved or posted song can be in, and the profile and community ErrorStates. There is no review step, release policy or videos step: every song can be used in members' videos and dances.",
      },
    },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const LONG_TITLE =
  "The Lantern Keeper’s Waltz, as we played it by the water on the last warm night of the year";
const LONG_LYRICS = [
  "Verse 1",
  "Hold the lantern low along the harbor wall",
  "Count the boats that answer when you call",
  "Every rope is singing and the tide is slow",
  "Keep a little light for the ones below",
  "",
  "Chorus",
  "Turn, turn, the evening is long",
  "Carry it home in the back of a song",
  "",
  "Verse 2",
  "Someone left a window open to the sea",
  "Someone laid the table out for three",
  "If the morning finds us where the water ends",
  "We will walk it back and call it friends",
  "",
  "Chorus",
  "Turn, turn, the evening is long",
  "Carry it home in the back of a song",
  "",
  "Verse 3",
  "When the last of all the lamps has burned away",
  "Sing it to the gulls at break of day",
].join("\n");

type Service = ReturnType<typeof service>;

/** The host the application mounts, with nothing drawn around the form. */
function HostPreview(props: { onPublished?: (url: string) => void; prepare?: (server: Service) => void }) {
  const server = service();
  const prepare = untrack(() => props.prepare);
  prepare?.(server);
  const store = browser();
  const context = hostContext();
  const scope = createCommunityComposerScope({
    current: () => context,
    refreshFeed: async () => {},
    trivia: props.onPublished ? { ready: () => true, published: event => props.onPublished!(event.url) } : undefined,
    transport: server.transport,
    platform: store.platform,
    observeIntervalMs: 60_000,
  });
  return (
    <main class="min-h-screen bg-background px-4 text-foreground md:py-8">
      <div class="mx-auto max-w-3xl">
        <CommunityComposerHost open scope={scope} onOpenChange={fn()} />
      </div>
    </main>
  );
}

/** Chooses the three recordings and writes a long title and long lyrics. */
async function fill(canvasElement: HTMLElement, recording = mp3("lantern-keeper-final-mix")) {
  const canvas = within(canvasElement);
  // The form unlocks once it has looked for a saved song.
  await canvas.findByRole("button", { name: "Add instrumental" });
  await userEvent.upload(canvas.getByLabelText("Upload audio"), recording);
  const title = canvas.getByLabelText(/^Title/);
  await waitFor(() => expect(title).not.toHaveValue(""));
  await userEvent.clear(title);
  await userEvent.click(title);
  await userEvent.paste(LONG_TITLE);
  await userEvent.upload(canvas.getByLabelText("Upload instrumental"), mp3("lantern-keeper-instrumental"));
  await userEvent.upload(canvas.getByLabelText("Upload vocals"), mp3("lantern-keeper-vocals"));
  await userEvent.click(canvas.getByLabelText(/^Lyrics/));
  await userEvent.paste(LONG_LYRICS);
  return canvas;
}

async function post(canvasElement: HTMLElement) {
  const canvas = await fill(canvasElement);
  const button = canvas.getByRole("button", { name: "Post" });
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
  return canvas;
}

async function picture() {
  const surface = document.createElement("canvas");
  surface.width = surface.height = 96;
  const paint = surface.getContext("2d")!;
  const shade = paint.createLinearGradient(0, 0, 96, 96);
  shade.addColorStop(0, "darkslategray");
  shade.addColorStop(1, "burlywood");
  paint.fillStyle = shade;
  paint.fillRect(0, 0, 96, 96);
  const blob = await new Promise<Blob>((resolve) => surface.toBlob((value) => resolve(value!), "image/png"));
  return new Uint8Array(await blob.arrayBuffer());
}

/** An MP3 whose own tags carry a title and a picture, as a musician's file does. */
function tagged(name: string, title: string, art: Uint8Array) {
  const text = (value: string) => Uint8Array.from(value, (letter) => letter.charCodeAt(0));
  const join = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((part) => [...part]));
  const frame = (id: string, body: Uint8Array) => {
    const head = new Uint8Array(10);
    head.set(text(id));
    new DataView(head.buffer).setUint32(4, body.length);
    return join(head, body);
  };
  const body = join(
    frame("TIT2", text("\0" + title)),
    frame("APIC", join(text("\0image/png\0\u0003\0"), art)),
  );
  const size = Uint8Array.from([21, 14, 7, 0], (shift) => (body.length >> shift) & 127);
  return new File([join(text("ID3"), Uint8Array.from([3, 0, 0]), size, body)], name, { type: "audio/mpeg" });
}

async function withEmbeddedCover(canvasElement: HTMLElement) {
  const canvas = await fill(canvasElement, tagged("lantern-keeper.mp3", "Lantern Keeper", await picture()));
  await canvas.findByRole("button", { name: "Replace cover art" });
  return canvas;
}

function UnavailablePreview(props: { failure: ComposerUnavailableState }) {
  const scope = createCommunityComposerScope({
    current: () => null,
    loading: () => false,
    refreshFeed: async () => {},
  });
  return (
    <main class="min-h-screen bg-background text-foreground">
      <CommunityComposerHost
        open
        scope={scope}
        onOpenChange={fn()}
        unavailable={() => props.failure}
      />
    </main>
  );
}

export const Empty: Story = {
  render: () => <HostPreview />,
};

export const Filled: Story = {
  render: () => <HostPreview />,
  play: async ({ canvasElement }) => {
    const canvas = await fill(canvasElement);
    await expect(canvas.queryByLabelText("Genius.com URL")).toBeNull();
    await expect(canvas.getByLabelText(/^Title/)).toHaveValue(LONG_TITLE);
    await expect(canvas.getByLabelText(/^Lyrics/)).toHaveValue(LONG_LYRICS);
    await expect(canvas.getByRole("button", { name: "Post" })).toBeEnabled();
  },
};

// The cover sits beside the title, so the author can add, replace or remove it.
export const CoverFromAudioFile: Story = {
  render: () => <HostPreview />,
  play: async ({ canvasElement }) => {
    const canvas = await withEmbeddedCover(canvasElement);
    await expect(canvas.getByRole("button", { name: "Replace cover art" })).toBeVisible();
  },
};

export const CoverRemoved: Story = {
  render: () => <HostPreview />,
  play: async ({ canvasElement }) => {
    const canvas = await withEmbeddedCover(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Remove cover art" }));
    await expect(await canvas.findByRole("button", { name: "Add cover art" })).toBeVisible();
    await expect(canvasElement.querySelector("[data-cover-preview]")).toBeNull();
  },
};

export const OwnCover: Story = {
  render: () => <HostPreview />,
  play: async ({ canvasElement }) => {
    const canvas = await fill(canvasElement);
    await userEvent.upload(
      canvas.getByLabelText("Upload cover art"),
      new File([await picture()], "harbor-at-night.png", { type: "image/png" }),
    );
    await expect(await canvas.findByRole("button", { name: "Replace cover art" })).toBeVisible();
  },
};

export const CoverRefused: Story = {
  render: () => <HostPreview />,
  play: async ({ canvasElement }) => {
    const canvas = await fill(canvasElement);
    await userEvent.upload(
      canvas.getByLabelText("Upload cover art"),
      new File(["GIF89a"], "harbor.png", { type: "image/png" }),
    );
    await expect(await canvas.findByText("Choose a JPEG, PNG or WebP image.")).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Add cover art" })).toBeEnabled();
  },
};

export const Uploading: Story = {
  render: () => <HostPreview prepare={(server) => void server.hold("instrumental")} />,
  play: async ({ canvasElement }) => {
    const canvas = await post(canvasElement);
    await expect(await canvas.findByText("1 of 3 files. Keep this page open.")).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Stop" })).toBeVisible();
  },
};

let release = () => {};
export const NotPosted: Story = {
  render: () => <HostPreview prepare={(server) => { release = server.hold("instrumental"); }} />,
  play: async ({ canvasElement }) => {
    const canvas = await post(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "Stop" }));
    release();
    await expect(await canvas.findByRole("button", { name: "Edit song" })).toBeEnabled();
  },
};

export const UploadFailed: Story = {
  render: () => <HostPreview prepare={(server) => server.fail("vocals", 503)} />,
  play: async ({ canvasElement }) => {
    const canvas = await post(canvasElement);
    await expect(await canvas.findByRole("heading", { name: "Couldn’t upload your song" })).toBeVisible();
    await expect(canvas.getByText("Nothing you added is lost.")).toBeVisible();
    const again = await canvas.findByRole("button", { name: "Try again" });
    await expect(again).toBeEnabled();
    await expect(canvas.queryByRole("button", { name: "Post" })).toBeNull();
    // In the middle of the page. A phone keeps its buttons at the bottom.
    const alert = canvas.getByRole("alert").getBoundingClientRect();
    const end = matchMedia("(min-width: 48rem)").matches ? again.getBoundingClientRect().bottom : alert.bottom;
    await expect(Math.abs((alert.top + end) / 2 - innerHeight / 2)).toBeLessThan(48);
  },
};

export const UploadFailedArabic: Story = {
  ...UploadFailed,
  beforeEach: inArabic,
  play: async ({ canvasElement }) => {
    const canvas = await post(canvasElement);
    await expect(await canvas.findByRole("heading", { name: "تعذّر رفع أغنيتك" })).toHaveAttribute("dir", "rtl");
    await expect(await canvas.findByRole("button", { name: "أعد المحاولة" })).toBeEnabled();
    await expect(canvas.getByRole("button", { name: "تعديل الأغنية" })).toBeEnabled();
  },
};

/** What was entered is still there behind Edit song. */
export const UploadFailedThenEdited: Story = {
  ...UploadFailed,
  play: async ({ canvasElement }) => {
    const canvas = await post(canvasElement);
    await canvas.findByRole("heading", { name: "Couldn’t upload your song" });
    await userEvent.click(canvas.getByRole("button", { name: "Edit song" }));
    await expect(await canvas.findByLabelText(/^Title/)).toHaveValue(LONG_TITLE);
    await expect(canvas.getByLabelText(/^Lyrics/)).toHaveValue(LONG_LYRICS);
    await expect(await canvas.findByRole("button", { name: "Remove vocals" })).toBeVisible();
  },
};

/** The server's own reason stands in place of the usual line. */
export const UploadFailedNoRoom: Story = {
  render: () => <HostPreview prepare={(server) => server.fail("reserve", { error: "media_capacity_full" })} />,
  play: async ({ canvasElement }) => {
    const canvas = await post(canvasElement);
    await expect(await canvas.findByRole("heading", { name: "Couldn’t upload your song" })).toBeVisible();
    await expect(canvas.getByText(/Posting isn’t possible right now\. Nothing you added is lost/)).toBeVisible();
  },
};

export const PublishUnconfirmed: Story = {
  render: () => <HostPreview prepare={(server) => server.fail("seal", 503)} />,
  play: async ({ canvasElement }) => {
    const canvas = await post(canvasElement);
    await expect(await canvas.findByRole("heading", { name: "Couldn’t confirm your song" })).toBeVisible();
    await expect(canvas.getByText("Trying again won’t post it twice.")).toBeVisible();
    await expect(await canvas.findByRole("button", { name: "Try again" })).toBeEnabled();
    await expect(canvas.queryByRole("button", { name: "Edit song" })).toBeNull();
  },
};

export const Published: Story = {
  render: () => <HostPreview prepare={(server) => { server.state.phase = "published"; }} />,
  play: async ({ canvasElement }) => {
    const canvas = await post(canvasElement);
    await expect(await canvas.findByRole("link", { name: "View song" })).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "Post another song" })).toBeNull();
  },
};

export const CouldNotProcess: Story = {
  render: () => <HostPreview prepare={(server) => {
    server.state.phase = "failed";
    server.state.errorCode = "recognition_original_unresolved";
  }} />,
  play: async ({ canvasElement }) => {
    const canvas = await post(canvasElement);
    await expect(await canvas.findByRole("heading", { name: "Couldn’t post this song" })).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Edit song" })).toBeVisible();
  },
};

// The server pauses and clears the pause itself: still one state, no button.
export const PausedOnServer: Story = {
  render: () => <HostPreview prepare={(server) => { server.state.phase = "uncertain"; }} />,
  play: async ({ canvasElement }) => {
    const canvas = await post(canvasElement);
    await expect(await canvas.findByRole("heading", { name: "Posting your song" })).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "Check again" })).toBeNull();
  },
};

export const ProfileRetryableError: Story = {
  render: () => (
    <UnavailablePreview
      failure={{
        tone: "retryable",
        title: "Couldn’t load your profile",
        description: "",
        actionLabel: "Try again",
        onAction: fn(),
      }}
    />
  ),
};

export const ProfileAuthRequired: Story = {
  render: () => (
    <UnavailablePreview
      failure={{
        tone: "calm",
        title: "You were signed out",
        description: "",
        actionLabel: "Sign in",
        onAction: fn(),
      }}
    />
  ),
};

export const CommunityUnavailable: Story = {
  render: () => (
    <UnavailablePreview
      failure={{
        tone: "retryable",
        title: "Couldn’t load the community",
        description: "",
        actionLabel: "Try again",
        onAction: fn(),
      }}
    />
  ),
};

const publishedLink = fn((_url: string) => { throw Error("Unavailable simulation"); });
const sourceURL = "https://genius.com/The-tidewater-harbor-lights-lyrics";

export const GeniusLink: Story = {
  render: () => <HostPreview prepare={server => { server.state.phase = "published"; }} onPublished={publishedLink} />,
  play: async ({ canvasElement }) => {
    publishedLink.mockClear();
    const canvas = await fill(canvasElement);
    const field = canvas.getByLabelText("Genius.com URL");
    await userEvent.click(field);
    await userEvent.paste(sourceURL);
    await expect(publishedLink).not.toHaveBeenCalled();
    await userEvent.click(canvas.getByRole("button", { name: "Post" }));
    await waitFor(() => expect(canvas.getByRole("link", { name: "View song" })).toBeVisible());
    await waitFor(() => expect(publishedLink).toHaveBeenCalledWith(sourceURL));
    await expect(publishedLink).toHaveBeenCalledTimes(1);
  },
};

export const InvalidGeniusLink: Story = {
  render: GeniusLink.render,
  play: async ({ canvasElement }) => {
    publishedLink.mockClear();
    const canvas = await fill(canvasElement);
    await userEvent.type(canvas.getByLabelText("Genius.com URL"), "https://other.invalid/song");
    await userEvent.tab();
    await expect(await canvas.findByText("Use the URL of one song on Genius.com.")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Post" }));
    await waitFor(() => expect(canvas.getByRole("link", { name: "View song" })).toBeVisible());
    await expect(publishedLink).not.toHaveBeenCalled();
  },
};

export const FailedPostWithLink: Story = {
  render: () => <HostPreview prepare={server => { server.state.phase = "failed"; server.state.errorCode = "recognition_original_unresolved"; }} onPublished={publishedLink} />,
  play: async ({ canvasElement }) => {
    publishedLink.mockClear();
    const canvas = await fill(canvasElement);
    await userEvent.type(canvas.getByLabelText("Genius.com URL"), sourceURL);
    await userEvent.click(canvas.getByRole("button", { name: "Post" }));
    await expect(await canvas.findByRole("heading", { name: "Couldn’t post this song" })).toBeVisible();
    await expect(publishedLink).not.toHaveBeenCalled();
  },
};
