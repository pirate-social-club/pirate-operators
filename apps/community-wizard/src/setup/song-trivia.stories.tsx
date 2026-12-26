import { createSignal, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { SetupHeading, SetupShell, SetupAction } from "./setup-shell.tsx";
import { TriviaSetup, type SetupStage } from "./trivia-pages.tsx";
import type { RouterCheck } from "../../../../packages/community/trivia-settings.ts";

const meta = {
  title: "Wizard/Screens/Song trivia",
  tags: ["screen"],
  parameters: {
    layout: "fullscreen",
    docs: { description: { component: "Two optional setup pages. Use sample values only. All checks, prices and saves are simulated." } },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const models = [
  { id: "openai/gpt-6.3-astra", name: "GPT-6.3 Astra · Low", maxCents: 59, recommended: true },
  { id: "mistralai/mistral-5-flash", name: "Mistral 5 Flash", maxCents: 1 },
  { id: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214", maxCents: 2 },
];
const checked: RouterCheck = { allowanceCents: 620, balanceCents: 1840, models };

function Preview(props: { stage?: SetupStage; result?: RouterCheck; busy?: boolean; failOnce?: boolean; rtl?: boolean }) {
  let failOnce = props.failOnce;
  const [done, setDone] = createSignal("");
  return (
    <Show when={!done()} fallback={
      <SetupShell>
        <SetupHeading title={done()} line="Preview only. No keys were saved." />
        <SetupAction label="Start again" onClick={() => setDone("")} />
      </SetupShell>
    }>
      <TriviaSetup
        initial={props.stage ?? { page: "genius" }}
        dir={props.rtl ? "rtl" : "ltr"}
        checkGenius={async () => "ok"}
        checkRouter={async () => props.busy ? new Promise<RouterCheck>(() => {}) : props.result ?? checked}
        refresh={async () => checked}
        enable={async () => {
          if (failOnce) { failOnce = false; throw new Error("Fixture unavailable"); }
          setDone("Song trivia enabled");
        }}
        disconnect={async () => { setDone("Song trivia disconnected"); }}
        onBack={() => setDone("Connections")}
        onSkip={() => setDone("Song trivia skipped")}
      />
    </Show>
  );
}
function verified(result: Partial<RouterCheck> = {}, model = models[0].id, open = false) {
  return <Preview stage={{ page: "models", check: { ...checked, ...result }, model, open }} />;
}

export const Genius: Story = { render: () => <Preview /> };
export const RejectedToken: Story = { render: () => <Preview stage={{ page: "genius", error: "rejected" }} /> };
export const OpenRouter: Story = { render: () => <Preview stage={{ page: "router" }} /> };
export const RejectedKey: Story = { render: () => <Preview stage={{ page: "router", error: "rejected" }} /> };
export const NetworkFailure: Story = { render: () => <Preview stage={{ page: "router", error: "offline" }} /> };
export const SelectModel: Story = { render: () => verified({}, "") };
export const SearchModels: Story = { render: () => verified({}, "", true) };
export const Ready: Story = { render: () => verified() };
export const NoAccountAccess: Story = { render: () => verified({ balanceCents: null }) };
export const NoKeyLimit: Story = { render: () => verified({ allowanceCents: null }) };
export const NoBalanceOrLimit: Story = {
  render: () => verified({ allowanceCents: null, balanceCents: null }),
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(page.getByRole("button", { name: "Enable trivia" })).toBeDisabled();
    await expect(page.getByRole("link", { name: "Set a key limit" })).toBeVisible();
  },
};
export const OutOfCredits: Story = {
  render: () => verified({ balanceCents: 0 }, ""),
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(page.getByRole("link", { name: "Add credits on OpenRouter" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Model, Choose a model" })).toBeVisible();
  },
};
export const NoCompatibleModel: Story = { render: () => verified({ models: [] }, "") };
export const KeyLimitReached: Story = { render: () => verified({ allowanceCents: 0 }) };
export const RightToLeft: Story = {
  render: () => <Preview rtl stage={{ page: "models", check: checked, model: models[0].id }} />,
};
export const LongModelName: Story = {
  render: () => verified({ models: [{ ...models[0], name: "Sample multilingual model with an extended context window and structured output support" }] }),
};
export const ModelRemoved: Story = {
  render: () => verified({}, "removed"),
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(page.getByText("Model unavailable. Choose another.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Enable trivia" })).toBeDisabled();
  },
};

export const CheckBothKeys: Story = {
  render: () => <Preview />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const button = (name: string) => page.findByRole("button", { name });
    await userEvent.type(page.getByLabelText(/Genius client access token/), "sample-token");
    await userEvent.click(await button("Continue"));
    await userEvent.type(await page.findByLabelText(/OpenRouter API key/), "sample-key");
    await userEvent.click(await button("Check key"));
    await expect(await page.findByText("$6.20")).toBeVisible();
    await expect(page.getByText("$18.40")).toBeVisible();
    await expect(page.queryByLabelText(/OpenRouter API key/)).toBeNull();
    await expect(await button("Enable trivia")).toBeDisabled();
    await userEvent.click(await button("Model, Choose a model"));
    await expect(await page.findByText("Recommended for quality")).toBeVisible();
    await expect(await page.findByText("DeepSeek V4.1 Flash 1214")).toBeVisible();
    await userEvent.type(await page.findByRole("textbox", { name: "Search models" }), "mistral");
    await userEvent.tab();
    await userEvent.keyboard("{Enter}");
    await expect(await page.findByText("At least 100 songs")).toBeVisible();
    const limit = page.getByRole("textbox", { name: /Daily limit/ });
    await userEvent.clear(limit);
    await userEvent.type(limit, "0.001");
    await expect(await button("Enable trivia")).toBeDisabled();
    await userEvent.clear(limit);
    await userEvent.type(limit, "0.50");
    await expect(await page.findByText("At least 50 songs")).toBeVisible();
    await userEvent.click(await button("Enable trivia"));
    await expect(await page.findByRole("heading", { name: "Song trivia enabled" })).toBeVisible();
  },
};

export const RecheckCredit: Story = {
  render: () => verified({ balanceCents: 0 }),
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(page.getByRole("button", { name: "Enable trivia" })).toBeDisabled();
    await userEvent.click(page.getByRole("button", { name: "Check again" }));
    await expect(await page.findByText("$6.20")).toBeVisible();
    await expect(page.getByRole("button", { name: "Enable trivia" })).toBeEnabled();
    await userEvent.click(page.getByRole("button", { name: "Change key" }));
    await expect(await page.findByLabelText(/OpenRouter API key/)).toHaveValue("");
    await expect(page.queryByText("$6.20")).toBeNull();
  },
};

export const Checking: Story = {
  render: () => <Preview busy stage={{ page: "router" }} />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await userEvent.type(page.getByLabelText(/OpenRouter API key/), "sample-key");
    await userEvent.click(page.getByRole("button", { name: "Check key" }));
    await expect(page.getByLabelText(/OpenRouter API key/)).toHaveValue("");
    await expect(page.getByRole("button", { name: "Skip" })).toBeDisabled();
  },
};
export const BelowMinimum: Story = {
  render: () => verified({ balanceCents: 99 }),
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(page.getByRole("button", { name: "Enable trivia" })).toBeDisabled();
    await expect(page.getByRole("link", { name: "Add credits on OpenRouter" })).toBeVisible();
    await expect(page.getByText(/At least \$1 must be available/)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Skip" }));
    await expect(await page.findByText("Song trivia skipped")).toBeVisible();
  },
};

export const BelowKeyMinimum: Story = {
  render: () => verified({ allowanceCents: 99 }),
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(page.getByText("$18.40")).toBeVisible();
    await expect(page.getByRole("link", { name: "Raise the key limit" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Enable trivia" })).toBeDisabled();
  },
};

export const MinimumCredit: Story = {
  render: () => verified({ balanceCents: 100, allowanceCents: 100 }),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole("button", { name: "Enable trivia" })).toBeEnabled();
  },
};
const connected = {
  page: "connected", check: checked, model: models[0].id, dailyCents: 250,
  genius: "connected", router: "connected",
} as const;
export const Connections: Story = {
  render: () => <Preview stage={connected} />,
};
export const ReplaceOneKey: Story = {
  render: () => <Preview stage={connected} />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await userEvent.click(page.getByRole("button", { name: "Replace OpenRouter" }));
    await expect(await page.findByLabelText(/OpenRouter API key/)).toHaveValue("");
    await expect(page.queryByLabelText(/Genius client access token/)).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Cancel" }));
    await userEvent.click(await page.findByRole("button", { name: "Replace Genius" }));
    await expect(await page.findByLabelText(/Genius client access token/)).toHaveValue("");
  },
};
export const RevisitGenius: Story = {
  render: () => <Preview />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await userEvent.type(page.getByLabelText(/Genius client access token/), "sample{Enter}");
    await expect(await page.findByLabelText(/OpenRouter API key/)).toHaveValue("");
    await userEvent.click(page.getByRole("button", { name: "Back" }));
    await expect(await page.findByText("Connected")).toBeVisible();
    await expect(page.queryByLabelText(/Genius client access token/)).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Continue" }));
    await expect(await page.findByLabelText(/OpenRouter API key/)).toHaveValue("");
  },
};
export const RetrySaving: Story = {
  render: () => <Preview failOnce stage={{ page: "models", check: checked, model: models[0].id }} />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await userEvent.click(page.getByRole("button", { name: "Enable trivia" }));
    await userEvent.click(await page.findByRole("button", { name: "Try again" }));
    await expect(await page.findByText("Song trivia enabled")).toBeVisible();
  },
};
export const DeclinedConnection: Story = {
  render: () => <Preview stage={{ ...connected, router: "declined" }} />,
};
export const ReplaceDeclinedConnection: Story = {
  render: () => <Preview stage={{ ...connected, router: "declined" }} />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(page.getByText("Declined")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Replace OpenRouter" }));
    await userEvent.type(await page.findByLabelText(/OpenRouter API key/), "sample{Enter}");
    await expect(await page.findByRole("button", { name: "Model, GPT-6.3 Astra · Low" })).toBeVisible();
    await expect(page.getByRole("textbox", { name: /Daily limit/ })).toHaveValue("2.50");
  },
};
export const CancelEdit: Story = {
  render: () => <Preview stage={connected} />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await userEvent.click(page.getByRole("button", { name: "Edit model and limit" }));
    const input = await page.findByRole("textbox", { name: /Daily limit/ });
    await userEvent.clear(input);
    await userEvent.type(input, "9.99");
    await userEvent.click(page.getByRole("button", { name: "Cancel" }));
    await userEvent.click(await page.findByRole("button", { name: "Edit model and limit" }));
    await expect(await page.findByRole("textbox", { name: /Daily limit/ })).toHaveValue("2.50");
  },
};
export const Disconnect: Story = {
  render: () => <Preview stage={connected} />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await userEvent.click(page.getByRole("button", { name: "Disconnect trivia" }));
    await expect(await page.findByText(/Published quizzes stay/)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Cancel" }));
    await userEvent.click(await page.findByRole("button", { name: "Disconnect trivia" }));
    await userEvent.click(await page.findByRole("button", { name: "Disconnect" }));
    await expect(await page.findByText("Song trivia disconnected")).toBeVisible();
  },
};
export const RefreshWhileSearching: Story = {
  render: () => verified({ balanceCents: 0 }, "", true),
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await userEvent.click(page.getByRole("button", { name: "Refresh models" }));
    await expect(await page.findByText("$6.20")).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Search models" })).toBeVisible();
  },
};
