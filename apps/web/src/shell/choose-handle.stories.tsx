import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { createEffect, createSignal, onCleanup } from "solid-js";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { ChooseHandle } from "./choose-handle.tsx";
import {
  createHandleStep, emptyHandleStep, type HandleSheetMode, type HandleStepState,
} from "./handle-step.ts";
import { PirateNamesError, type PirateNamesPort } from "./pirate-names.ts";
import {
  fixtureClaim, fixtureMine, fixtureQuote, fixtureSuggestion,
} from "../../test/pirate-names-fixtures.ts";

const meta = {
  title: "Shell/Flows/Choose handle",
  tags: ["flow"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Paper Flows/Auth/ChooseHandle. The real handle controller runs against a fixture port whose " +
          "responses have the claim service's exact shapes (/api/pirate-names/{mine,suggest,quote,claims}). " +
          "No session, claim service, signing or chain call runs here.",
      },
    },
  },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const never = <T,>() => new Promise<T>(() => {});
function port(overrides: Partial<PirateNamesPort> = {}): PirateNamesPort {
  return {
    mine: async () => fixtureMine(),
    suggest: async () => fixtureSuggestion(),
    quote: async (label) => fixtureQuote(label),
    claim: async (label) => fixtureClaim(label, "consumed"),
    claimStatus: async () => fixtureClaim("quiet-harbor-4821", "consumed"),
    ...overrides,
  };
}

function Preview(props: {
  names: PirateNamesPort;
  mode: HandleSheetMode;
  forceMobile?: boolean;
  backdrop?: string;
}) {
  const [state, setState] = createSignal<HandleStepState>(emptyHandleStep(null), { ownedWrite: true });
  const step = createHandleStep({
    owner: () => "story-account",
    names: props.names,
    newKey: () => "story-idempotency-key-0001",
    changed: setState,
    // Only the offer opens by itself, as after a first sign-in.
    offered: () => props.mode !== "offer",
    markOffered: () => {},
    quoteDelayMs: 0,
    pollMs: 100,
    slowPollMs: 100,
    slowAfterMs: 400,
  });
  let opened = false;
  createEffect(() => state().service, (service) => {
    if (service === "on" && props.mode !== "offer" && !opened) {
      opened = true;
      void step.open(props.mode);
    }
  });
  queueMicrotask(() => step.sync());
  onCleanup(() => step.dispose());
  let backdrop: HTMLElement | undefined;
  return (
    <main class="min-h-screen bg-background p-5 text-foreground" tabindex={-1}
      ref={(node) => { backdrop = node; }}>
      <h1 class="text-lg font-semibold">{props.backdrop ?? "Harbor Collective"}</h1>
      <p class="text-sm text-muted-foreground" data-story-handle-state={state().mode ?? "closed"}>
        {state().claim?.state === "consumed" ? "Posting as " + state().claim!.name
          : state().fallback ? "Posting continues without a handle" : ""}
      </p>
      <ChooseHandle state={state()} forceMobile={props.forceMobile ?? true}
        returnFocus={() => backdrop}
        onInput={(label) => step.input(label)}
        onSubmit={() => void step.submit()}
        onClose={() => step.close()} />
    </main>
  );
}

const body = (canvasElement: HTMLElement) => within(canvasElement.ownerDocument.body);
async function sheet(canvasElement: HTMLElement, name = "Choose your handle") {
  const dialog = await body(canvasElement).findByRole("dialog", { name });
  return within(dialog);
}
/** Nothing jumps when the state changes. */
async function expectOneHeight(canvasElement: HTMLElement) {
  await expect(body(canvasElement).getByRole("dialog").offsetHeight).toBe(252);
}
async function retype(canvasElement: HTMLElement, value: string) {
  const dialog = await sheet(canvasElement);
  await dialog.findByText("Available.");
  const field = dialog.getByLabelText("Handle");
  await userEvent.clear(field);
  await userEvent.type(field, value);
  return { dialog, field };
}

export const Suggested: Story = {
  render: () => <Preview names={port()} mode="offer" />,
  play: async ({ canvasElement }) => {
    const dialog = await sheet(canvasElement);
    await expect(await dialog.findByText("Available.")).toBeVisible();
    await expect(dialog.getByLabelText("Handle")).toHaveValue("quiet-harbor-4821");
    await expect(dialog.getByText(".pirate")).toBeVisible();
    await expectOneHeight(canvasElement);
    await expect(dialog.getByRole("button", { name: "Claim handle" })).toBeEnabled();
  },
};

export const Typing: Story = {
  render: () => <Preview names={port()} mode="offer" />,
  play: async ({ canvasElement }) => {
    const { dialog } = await retype(canvasElement, "nightow");
    await expect(dialog.getByText("8–63 characters.")).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Claim handle" })).toBeDisabled();
  },
};

export const Checking: Story = {
  render: () => <Preview names={port({ quote: () => never() })} mode="offer" />,
  play: async ({ canvasElement }) => {
    const { dialog } = await retype(canvasElement, "nightowl");
    await expect(await dialog.findByText("Checking…")).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Claim handle" })).toBeDisabled();
  },
};

export const Available: Story = {
  render: () => <Preview names={port()} mode="offer" />,
  play: async ({ canvasElement }) => {
    const { dialog } = await retype(canvasElement, "nightowl");
    await expect(await dialog.findByText("Available.")).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Claim handle" })).toBeEnabled();
  },
};

export const Taken: Story = {
  render: () => <Preview names={port({ quote: async (label) => fixtureQuote(label, "name_taken") })} mode="offer" />,
  play: async ({ canvasElement }) => {
    const { dialog, field } = await retype(canvasElement, "nightowl");
    await expect(await dialog.findByText("That handle is taken. Try another.")).toBeVisible();
    await expect(field).toHaveAttribute("aria-invalid", "true");
    await expect(dialog.getByRole("button", { name: "Claim handle" })).toBeDisabled();
  },
};

export const NotAllowed: Story = {
  render: () => <Preview names={port()} mode="offer" />,
  play: async ({ canvasElement }) => {
    const { dialog, field } = await retype(canvasElement, "Night_Owl");
    await expect(dialog.getByText("Use lowercase letters, numbers and hyphens.")).toBeVisible();
    await expect(field).toHaveAttribute("aria-invalid", "true");
    await expect(dialog.getByRole("button", { name: "Claim handle" })).toBeDisabled();
  },
};

const cannotCheck = () => port({ quote: () => Promise.reject(new PirateNamesError("unavailable", 503)) });

export const CouldNotCheck: Story = {
  render: () => <Preview names={cannotCheck()} mode="offer" />,
  play: async ({ canvasElement }) => {
    const { dialog } = await retype(canvasElement, "nightowl");
    await expect(await dialog.findByText("Couldn’t check that handle.")).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Try again" })).toBeEnabled();
    await expect(dialog.queryByRole("button", { name: "Continue without a handle" })).toBeNull();
    await expectOneHeight(canvasElement);
  },
};

/** A failed check may not hold up the first public action. */
export const RequiredCouldNotCheck: Story = {
  render: () => <Preview names={cannotCheck()} mode="required" backdrop="New post" />,
  play: async ({ canvasElement }) => {
    const { dialog } = await retype(canvasElement, "nightowl");
    await expect(await dialog.findByRole("button", { name: "Try again" })).toBeEnabled();
    await userEvent.click(dialog.getByRole("button", { name: "Continue without a handle" }));
    await waitFor(() => expect(body(canvasElement).queryByRole("dialog")).toBeNull());
  },
};

export const GettingIt: Story = {
  render: () => <Preview names={port({ claim: () => never() })} mode="offer" />,
  play: async ({ canvasElement }) => {
    const dialog = await sheet(canvasElement);
    await dialog.findByText("Available.");
    await userEvent.click(dialog.getByRole("button", { name: "Claim handle" }));
    await expect(await dialog.findByRole("heading", { name: "Claiming handle…" })).toBeVisible();
    await expect(dialog.getByText("quiet-harbor-4821.pirate")).toBeVisible();
    await expect(dialog.queryAllByRole("button")).toHaveLength(0);
    await expect(dialog.queryByRole("textbox")).toBeNull();
    await expectOneHeight(canvasElement);
  },
};

/** An earlier claim ran out. The sheet names the handle being claimed now. */
export const GettingAnother: Story = {
  render: () => <Preview mode="profile" names={port({
    mine: async () => fixtureMine(fixtureClaim("tide-pool-1234", "expired-unconsumed")),
    claim: () => never(),
  })} />,
  play: async ({ canvasElement }) => {
    const dialog = await sheet(canvasElement);
    await dialog.findByText("Available.");
    await userEvent.click(dialog.getByRole("button", { name: "Claim handle" }));
    await expect(await dialog.findByText("quiet-harbor-4821.pirate")).toBeVisible();
    await expect(dialog.queryByText("tide-pool-1234.pirate")).toBeNull();
  },
};

const neverSettles = () => port({
  claim: async (label) => fixtureClaim(label, "pending"),
  claimStatus: async () => fixtureClaim("quiet-harbor-4821", "pending"),
});

/** The chain is slow. Nothing failed, and the sheet can be left. */
export const StillConfirming: Story = {
  render: () => <Preview names={neverSettles()} mode="offer" />,
  play: async ({ canvasElement }) => {
    const dialog = await sheet(canvasElement);
    await dialog.findByText("Available.");
    await userEvent.click(dialog.getByRole("button", { name: "Claim handle" }));
    await expect(await dialog.findByText("Still claiming handle…", undefined, { timeout: 3000 })).toBeVisible();
    await expect(dialog.queryByText("Couldn’t claim handle")).toBeNull();
    await expectOneHeight(canvasElement);
    await userEvent.click(dialog.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(body(canvasElement).queryByRole("dialog")).toBeNull());
  },
};

export const RequiredStillConfirming: Story = {
  render: () => <Preview names={neverSettles()} mode="required" backdrop="New post" />,
  play: async ({ canvasElement }) => {
    const dialog = await sheet(canvasElement);
    await dialog.findByText("Available.");
    await userEvent.click(dialog.getByRole("button", { name: "Claim handle" }));
    await expect(await dialog.findByText("Still claiming handle…", undefined, { timeout: 3000 })).toBeVisible();
    await expect(dialog.queryByRole("button", { name: "Continue" })).toBeNull();
    await userEvent.keyboard("{Escape}");
    await expect(body(canvasElement).getByRole("dialog", { name: "Still claiming handle…" })).toBeVisible();
  },
};

export const Done: Story = {
  render: () => <Preview names={port({ claim: async (label) => fixtureClaim(label, "pending") })} mode="offer" />,
  play: async ({ canvasElement }) => {
    const dialog = await sheet(canvasElement);
    await dialog.findByText("Available.");
    await userEvent.click(dialog.getByRole("button", { name: "Claim handle" }));
    // Pending is never shown as yours; only the settled claim says ready.
    const ready = await body(canvasElement).findByRole("dialog", { name: "quiet-harbor-4821.pirate" });
    await expect(within(ready).getByText("Your handle is ready.")).toBeVisible();
    await expectOneHeight(canvasElement);
    await userEvent.click(within(ready).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(body(canvasElement).queryByRole("dialog")).toBeNull());
  },
};

export const CouldNotGetIt: Story = {
  render: () => (
    <Preview mode="offer" names={port({
      suggest: () => Promise.reject(new PirateNamesError("suggestion_unavailable", 503)),
    })} />
  ),
  play: async ({ canvasElement }) => {
    const dialog = await sheet(canvasElement, "Couldn’t claim handle");
    await expect(await dialog.findByText("Couldn’t claim handle")).toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(body(canvasElement).queryByRole("dialog")).toBeNull());
  },
};

export const RequiredAtFirstPost: Story = {
  render: () => (
    <Preview mode="required" backdrop="New post" names={port({
      claim: async (label) => fixtureClaim(label, "pending"),
    })} />
  ),
  play: async ({ canvasElement }) => {
    const dialog = await sheet(canvasElement);
    await dialog.findByText("Available.");
    await expect(dialog.queryByRole("button", { name: "Close" })).toBeNull();
    await userEvent.keyboard("{Escape}");
    await expect(body(canvasElement).getByRole("dialog", { name: "Choose your handle" })).toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Claim handle" }));
    // Once the handle settles, the post continues without a second press.
    await waitFor(() => expect(body(canvasElement).queryByRole("dialog")).toBeNull());
    await expect(within(canvasElement).getByText("Posting as quiet-harbor-4821.pirate")).toBeVisible();
  },
};

export const RequiredFallback: Story = {
  render: () => (
    <Preview mode="required" backdrop="New post" names={port({
      claim: () => Promise.reject(new PirateNamesError("service_unavailable", 503)),
    })} />
  ),
  play: async ({ canvasElement }) => {
    const dialog = await sheet(canvasElement);
    await dialog.findByText("Available.");
    await userEvent.click(dialog.getByRole("button", { name: "Claim handle" }));
    await expect(await dialog.findByText("Couldn’t claim handle")).toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(body(canvasElement).queryByRole("dialog")).toBeNull());
    await expect(within(canvasElement).getByText("Posting continues without a handle")).toBeVisible();
  },
};

export const Desktop: Story = {
  render: () => <Preview names={port()} mode="profile" forceMobile={false} />,
  play: async ({ canvasElement }) => {
    const dialog = await sheet(canvasElement);
    await dialog.findByText("Available.");
    await expect(dialog.getByRole("button", { name: /close/i })).toBeVisible();
  },
};

export const DesktopRequired: Story = {
  render: () => <Preview names={port()} mode="required" backdrop="New post" forceMobile={false} />,
  play: async ({ canvasElement }) => {
    const dialog = await sheet(canvasElement);
    await dialog.findByText("Available.");
    await expect(dialog.queryByRole("button", { name: /close/i })).toBeNull();
  },
};
