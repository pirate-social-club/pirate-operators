import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { MEDIA_VERSION } from "../../../../packages/community-media/contracts.ts";
import { OwnerVideos } from "./owner-videos.tsx";

const readyVideo = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "Evening song",
  state: "ready",
  durationMs: 14_000,
  createdAt: Date.UTC(2026, 11, 7, 18, 0, 0),
  readyAt: Date.UTC(2026, 11, 7, 18, 1, 0),
};

const processingVideo = {
  id: "22222222-2222-4222-8222-222222222222",
  title: "Harbor rehearsal",
  state: "processing",
  durationMs: 9_000,
  createdAt: Date.UTC(2026, 11, 7, 17, 0, 0),
  readyAt: null,
};

type OwnerVideosScenario =
  | "ready-withdraw"
  | "load-failure-retry"
  | "withdraw-failure"
  | "session-expired"
  | "empty";

function makeTransport(scenario: OwnerVideosScenario): typeof fetch {
  let listCalls = 0;
  return async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.startsWith("/api/media") && method === "GET") {
      listCalls += 1;
      if (scenario === "session-expired") {
        return Response.json(
          { error: "media_authentication_required" },
          { status: 401 },
        );
      }
      if (scenario === "load-failure-retry" && listCalls === 1) {
        return Response.json(
          { error: "media_service_unavailable" },
          { status: 503 },
        );
      }
      if (scenario === "empty") {
        return Response.json({
          version: MEDIA_VERSION,
          items: [],
          cursor: null,
        });
      }
      return Response.json({
        version: MEDIA_VERSION,
        items:
          scenario === "ready-withdraw"
            ? [readyVideo, processingVideo]
            : [readyVideo],
        cursor: null,
      });
    }
    if (method === "DELETE") {
      if (scenario === "withdraw-failure") {
        return Response.json(
          { error: "media_service_unavailable" },
          { status: 503 },
        );
      }
      return Response.json({
        id: readyVideo.id,
        purpose: "public-feed",
        state: "withdrawn",
      });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  };
}

function OwnerVideosFixture(props: {
  scenario: OwnerVideosScenario;
  onWithdrawn: (id: string) => void;
}) {
  return (
    <div class="mx-auto max-w-xl bg-background p-6 text-foreground">
      <OwnerVideos
        authorityKey={`catalog:${props.scenario}`}
        accountId="member-story-1"
        csrf={() => "catalog-csrf"}
        onWithdrawn={props.onWithdrawn}
        transport={makeTransport(props.scenario)}
      />
    </div>
  );
}

const meta = {
  title: "Shell/Parts/Owner videos",
  tags: ["part"],
  component: OwnerVideosFixture,
  args: {
    scenario: "ready-withdraw",
    onWithdrawn: fn(),
  },
  parameters: {
    layout: "padded",
    docs: {
      description: {
        component:
          "The account-settings videos drawer (OwnerVideos) driven through its transport port. Covers expanding on demand, withdrawal confirmation and cancellation, load failure retry, withdrawal failure recovery, 401 auth loss and the empty list without network traffic.",
      },
    },
  },
} satisfies Meta<typeof OwnerVideosFixture>;

export default meta;
type Story = StoryObj<typeof meta>;

export const ReadyAndWithdraw: Story = {
  args: { scenario: "ready-withdraw" },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Your videos" }));
    await expect(await canvas.findByText("Evening song")).toBeVisible();
    const withdrawButtons = canvas.getAllByRole("button", { name: "Withdraw" });
    await userEvent.click(withdrawButtons[0]!);
    await expect(
      canvas.getByText(/You can’t undo this\./),
    ).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Cancel" }));
    await expect(canvas.queryByRole("button", { name: "Confirm withdrawal" })).toBeNull();
    await userEvent.click(
      canvas.getAllByRole("button", { name: "Withdraw" })[0]!,
    );
    await userEvent.click(
      canvas.getByRole("button", { name: "Confirm withdrawal" }),
    );
    await expect(await canvas.findByRole("status")).toHaveTextContent(
      "Video withdrawn from this community.",
    );
    await expect(args.onWithdrawn).toHaveBeenCalledWith(readyVideo.id);
  },
};

export const LoadFailureRecovery: Story = {
  args: { scenario: "load-failure-retry" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Your videos" }));
    await expect(await canvas.findByRole("alert")).toHaveTextContent(
      "Couldn’t load your videos. Try again.",
    );
    await userEvent.click(canvas.getByRole("button", { name: "Try again" }));
    await expect(await canvas.findByText("Evening song")).toBeVisible();
    await expect(canvas.queryByRole("alert")).toBeNull();
  },
};

export const WithdrawFailureRecovery: Story = {
  args: { scenario: "withdraw-failure" },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Your videos" }));
    await expect(await canvas.findByText("Evening song")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Withdraw" }));
    await userEvent.click(
      canvas.getByRole("button", { name: "Confirm withdrawal" }),
    );
    await expect(await canvas.findByRole("alert")).toHaveTextContent(
      "Couldn’t confirm withdrawal. Try again or reopen Your videos to check.",
    );
    await expect(canvas.getByText("Evening song")).toBeVisible();
    await expect(
      canvas.getByRole("button", { name: "Confirm withdrawal" }),
    ).toBeEnabled();
    await expect(args.onWithdrawn).not.toHaveBeenCalled();
  },
};

export const SessionExpired: Story = {
  args: { scenario: "session-expired" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Your videos" }));
    await expect(await canvas.findByRole("alert")).toHaveTextContent(
      "Your account could not be verified. Reload and sign in again.",
    );
    await expect(canvas.queryByRole("button", { name: "Try again" })).toBeNull();
  },
};

export const Empty: Story = {
  args: { scenario: "empty" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Your videos" }));
    await expect(
      await canvas.findByText("No videos to manage."),
    ).toBeVisible();
  },
};
