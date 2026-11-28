import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { LiveBroadcastFlow, type LiveBroadcastPorts } from "./live-broadcast.tsx";
import type { LiveFundingPhase, LiveSetupView } from "../../../../packages/community/live.ts";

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
function ports(initial: LiveSetupView): LiveBroadcastPorts {
  return {
    openPreview: async () => null,
    createSetup: async () => setupFor("waiting"),
    readSetup: async () => initial,
    goLive: async () => ({ ...initial, phase: "ready", confirmations: 3 }),
    copyAddress: async () => true,
  };
}

function LiveBroadcastFixture(props: {
  phase: "preview" | LiveFundingPhase;
  viewportWidth: number;
}) {
  const initial = props.phase === "preview" ? undefined : setupFor(
    props.phase,
    props.phase === "confirming" ? 1 : props.phase === "waiting" ? 0 : 3,
  );
  return (
    <main class="min-h-dvh bg-background p-4 text-foreground md:p-8" style={{ width: `${props.viewportWidth}px` }}>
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
    viewportWidth: 390,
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
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByLabelText("Live title");
    const title = canvas.getByLabelText("Live title");
    await userEvent.type(title, "Saturday studio session");
    await userEvent.click(canvas.getByRole("button", { name: "Continue" }));
    await canvas.findByText("Waiting for payment");
    await expect(canvas.getByText("1.11 xBZZ")).toBeTruthy();
  },
};
export const DesktopPreviewBeforePayment: Story = {
  name: "Desktop pre-payment preview",
  args: { viewportWidth: 1280 },
  globals: { viewport: { value: "liveDesktop" } },
};
export const MobilePaymentWaiting: Story = {
  name: "Mobile payment waiting",
  args: { phase: "waiting" },
  globals: { viewport: { value: "livePhone" } },
};
export const DesktopPaymentWaiting: Story = {
  name: "Desktop payment waiting",
  args: { phase: "waiting", viewportWidth: 1280 },
  globals: { viewport: { value: "liveDesktop" } },
};
export const MobilePaymentConfirming: Story = {
  name: "Mobile payment confirming",
  args: { phase: "confirming" },
  globals: { viewport: { value: "livePhone" } },
};
export const DesktopPaymentConfirming: Story = {
  name: "Desktop payment confirming",
  args: { phase: "confirming", viewportWidth: 1280 },
  globals: { viewport: { value: "liveDesktop" } },
};
export const MobilePreparingLive: Story = {
  name: "Mobile preparing live",
  args: { phase: "preparing" },
  globals: { viewport: { value: "livePhone" } },
};
export const DesktopPreparingLive: Story = {
  name: "Desktop preparing live",
  args: { phase: "preparing", viewportWidth: 1280 },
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
  args: { phase: "ready", viewportWidth: 1280 },
  globals: { viewport: { value: "liveDesktop" } },
};
