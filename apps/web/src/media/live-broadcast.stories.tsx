import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, within } from "storybook/test";
import { LiveBroadcastFlow, type LiveBroadcastPorts } from "./live-broadcast.tsx";
import type { LiveBroadcastView, LiveFundingPhase, LiveSetupView } from "../../../../packages/community/live.ts";

const createdAt = Date.UTC(2026, 10, 28, 12, 0, 0);
function setupFor(phase: LiveFundingPhase, confirmations = 0): LiveSetupView {
  return {
    schema: "pirate.community-live/1",
    id: "11111111-1111-4111-8111-111111111111",
    communityId: "catalog-community",
    accountId: "owner-account",
    title: "Saturday studio session",
    phase,
    confirmations,
    requiredConfirmations: 3,
    amountDisplay: "1.11 xBZZ",
    network: "Gnosis",
    paymentAddress: "0x0000000000000000000000000000000000000001",
    fundedUntilMs: createdAt + 72 * 60 * 60 * 1000,
    replayHours: 72,
    fundingMode: "local-fixture",
    createdAtMs: createdAt,
    updatedAtMs: createdAt,
  };
}
function broadcastFor(setup: LiveSetupView): LiveBroadcastView {
  return {
    schema: "pirate.community-live-broadcast/1",
    id: "22222222-2222-4222-8222-222222222222",
    setupId: setup.id,
    communityId: setup.communityId,
    accountId: setup.accountId,
    postId: `0x${"ab".repeat(32)}`,
    slug: "saturday-studio-session-abababab",
    postPath: "/posts/saturday-studio-session-abababab/",
    title: setup.title,
    state: "live",
    startedAtMs: createdAt,
    replayUntilMs: createdAt + 72 * 60 * 60 * 1000,
    playlistPath: "live.m3u8",
    createdAtMs: createdAt,
    updatedAtMs: createdAt,
  };
}
function ports(initial: LiveSetupView): LiveBroadcastPorts {
  const broadcast = broadcastFor(initial);
  return {
    openPreview: async () => null,
    createSetup: async () => setupFor("waiting"),
    readSetup: async () => initial,
    goLive: async () => ({ setup: { ...initial, phase: "ready", confirmations: 3 }, broadcast }),
    readBroadcast: async () => broadcast,
    endBroadcast: async () => ({ ...broadcast, state: "ended", endedAtMs: createdAt + 60_000 }),
    uploadFile: async () => undefined,
    startCapture: async () => ({
      error: new Promise<void>(() => undefined),
      uploadedPaths: () => [],
      bytesUploaded: () => 0,
      encoderStoppedAtMs: () => undefined,
      stop: async () => undefined,
      cancel: async () => undefined,
    }),
    copyAddress: async () => true,
  };
}

function LiveBroadcastFixture(props: {
  phase: "preview" | LiveFundingPhase;
}) {
  const initial = props.phase === "preview" ? undefined : setupFor(
    props.phase,
    props.phase === "confirming" ? 1 : props.phase === "waiting" ? 0 : 3,
  );
  return (
    <main class="min-h-dvh w-full bg-background text-foreground md:grid md:place-items-center md:p-8">
      <LiveBroadcastFlow
        initialSetup={initial}
        onClose={() => undefined}
        ports={ports(initial ?? setupFor("waiting"))}
      />
    </main>
  );
}

const meta = {
  title: "Live/Broadcast",
  tags: ["flow"],
  component: LiveBroadcastFixture,
  args: {
    phase: "preview",
  },
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Renders the production LiveBroadcastFlow owner component through the pre-payment preview, external xBZZ payment progression, and funded-ready state. Story ports return deterministic local fixture setup data; no camera, clipboard, payment, chain or funded storage operation runs.",
      },
    },
    viewport: {
      options: {
        livePhone: { name: "Live phone", styles: { width: "390px", height: "844px" } },
        liveDesktop: { name: "Live desktop", styles: { width: "1280px", height: "900px" } },
      },
    },
  },
} satisfies Meta<typeof LiveBroadcastFixture>;
export default meta;
type Story = StoryObj<typeof meta>;

export const MobilePreviewBeforePayment: Story = {
  name: "Mobile pre-payment preview",
  globals: { viewport: { value: "livePhone" } },
};
export const DesktopPreviewBeforePayment: Story = {
  name: "Desktop pre-payment preview",
  globals: { viewport: { value: "liveDesktop" } },
};
export const MobilePaymentWaiting: Story = {
  name: "Mobile payment waiting",
  args: { phase: "waiting" },
  globals: { viewport: { value: "livePhone" } },
};
export const DesktopPaymentWaiting: Story = {
  name: "Desktop payment waiting",
  args: { phase: "waiting" },
  globals: { viewport: { value: "liveDesktop" } },
};
export const MobilePaymentConfirming: Story = {
  name: "Mobile payment confirming",
  args: { phase: "confirming" },
  globals: { viewport: { value: "livePhone" } },
};
export const DesktopPaymentConfirming: Story = {
  name: "Desktop payment confirming",
  args: { phase: "confirming" },
  globals: { viewport: { value: "liveDesktop" } },
};
export const MobilePreparingLive: Story = {
  name: "Mobile preparing live",
  args: { phase: "preparing" },
  globals: { viewport: { value: "livePhone" } },
};
export const DesktopPreparingLive: Story = {
  name: "Desktop preparing live",
  args: { phase: "preparing" },
  globals: { viewport: { value: "liveDesktop" } },
};
export const MobileReadyGoLive: Story = {
  name: "Mobile funded ready",
  args: { phase: "ready" },
  globals: { viewport: { value: "livePhone" } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("button", { name: "Go live" })).toBeTruthy();
    await expect(canvas.getByText(/This is public media/)).toBeTruthy();
  },
};
export const DesktopReadyGoLive: Story = {
  name: "Desktop funded ready",
  args: { phase: "ready" },
  globals: { viewport: { value: "liveDesktop" } },
};
