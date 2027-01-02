import { createSignal, Match, Show, Switch } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { CommunityAppShell } from "../live/app-shell.tsx";
import { VerifySheet, type VerifyState } from "../verification/verify-sheet.tsx";
import { createCommunityShellStoryClient } from "./community-shell-story-client.ts";
import { AddToHomeScreenSheet, NotificationsOffSheet } from "./install-sheets.tsx";
import {
  NotificationsContent,
  type NotificationResult,
  type NotificationTodoKind,
} from "./notifications-content.tsx";
import { NotificationsPage } from "./notifications-page.tsx";

const results: readonly NotificationResult[] = [
  { id: "won", tone: "won", text: "You won 12 USDm", age: "1h", unread: true },
  { id: "passed", tone: "passed", text: "Your dance passed", age: "2h" },
  { id: "failed", tone: "not-passed", text: "Your dance didn't pass", age: "1d" },
  { id: "unreviewed", tone: "neutral", text: "Your dance wasn't reviewed", age: "2d" },
  { id: "unposted", tone: "problem", text: "Your video couldn't be posted", age: "2d" },
  { id: "removed", tone: "problem", text: "Your video broke the guidelines", age: "3d" },
];

interface PreviewProps {
  status: "ready" | "loading" | "failed";
  todos: readonly NotificationTodoKind[];
  results: readonly NotificationResult[];
}

function Preview(props: PreviewProps) {
  const client = createCommunityShellStoryClient({
    name: "Harbor Collective",
    communityId: "harbor-collective",
    view: "notifications",
    walletPage: false,
    practiceOpen: false,
    signedIn: true,
    ready: true,
    busy: false,
    canSignIn: true,
    accountHandle: "harbor.8s28",
  });
  const device = window.matchMedia("(max-width: 767px)").matches ? "iphone" : "desktop";
  const [open, setOpen] = createSignal<NotificationTodoKind>();
  const [check, setCheck] = createSignal<VerifyState>({ step: "start" });
  const [retrying, setRetrying] = createSignal(false);
  const close = () => {
    setOpen(undefined);
    setCheck({ step: "start" });
  };
  const view = () => {
    if (props.status === "loading" || retrying()) return { status: "loading" } as const;
    if (props.status === "failed") return { status: "failed", onRetry: () => setRetrying(true) } as const;
    return {
      status: "ready",
      todos: props.todos.map((kind) => ({ kind, onOpen: () => setOpen(kind) })),
      results: props.results,
    } as const;
  };
  return (
    <CommunityAppShell {...client.snapshot()} onSignIn={() => void client.signIn()}>
      <NotificationsPage>
        <NotificationsContent view={view()} />
      </NotificationsPage>
      <Switch>
        <Match when={open() === "prove-human"}>
          <VerifySheet state={check()} device={device} qrSrc="/storybook/sample-scan.svg"
            onChoose={(method) => setCheck({ step: "scan", method })}
            onOpenApp={(method) => setCheck({ step: "waiting", method })}
            onBack={() => setCheck({ step: "start" })}
            onRetry={() => setCheck({ step: "start" })}
            onCancel={close} onClose={close} />
        </Match>
        <Match when={open() === "add-to-home-screen"}>
          <AddToHomeScreenSheet onClose={close} />
        </Match>
        <Match when={open() === "turn-on-notifications"}>
          <NotificationsOffSheet device={device === "desktop" ? "desktop" : "phone"} onClose={close} />
        </Match>
      </Switch>
      <Show when={retrying()}>
        <span class="sr-only">This preview stays loading after Try again.</span>
      </Show>
    </CommunityAppShell>
  );
}

const meta = {
  title: "Shell/Screens/Notifications (planned)",
  tags: ["screen", "planned"],
  component: Preview,
  args: { status: "ready", todos: [], results: [] },
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Proposed Paper Screens/Shell/Notifications inside the production shell and page. The app shows a prize to claim and a reviewed dance; the other rows and every to-do are still planned. The to-do rows open the planned sheets. Turn on notifications shows the sheet for a refused permission.",
      },
    },
  },
} satisfies Meta<typeof Preview>;

export default meta;
type Story = StoryObj<typeof meta>;

export const NewMember: Story = {
  name: "New member on iPhone",
  args: { todos: ["prove-human", "add-to-home-screen"] },
  globals: { viewport: { value: "mobile1", isRotated: false } },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole("button", { name: "Add to home screen" }));
    const dialog = await within(document.body).findByRole("dialog", { name: "Add to home screen" });
    await expect(within(dialog).getByRole("button", { name: "Close" })).toBeVisible();
  },
};
export const WithResults: Story = {
  name: "To-dos with results, iPhone browser",
  args: { todos: ["prove-human", "add-to-home-screen"], results },
  globals: { viewport: { value: "mobile1", isRotated: false } },
};
export const FromTheIcon: Story = {
  name: "From the home screen icon or Android",
  args: { todos: ["prove-human", "turn-on-notifications"], results: [results[0]!, results[1]!, results[3]!] },
  globals: { viewport: { value: "mobile1", isRotated: false } },
};
export const Computer: Story = { args: { todos: ["prove-human", "turn-on-notifications"], results } };
export const Empty: Story = { globals: { viewport: { value: "mobile1", isRotated: false } } };
export const Loading: Story = { args: { status: "loading" }, globals: { viewport: { value: "mobile1", isRotated: false } } };
export const CouldNotLoad: Story = { name: "Couldn't load", args: { status: "failed" }, globals: { viewport: { value: "mobile1", isRotated: false } } };
