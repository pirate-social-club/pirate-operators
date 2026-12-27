import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { SetupShell } from "./setup-shell.tsx";
import { OpenRouterModel } from "./openrouter-model.tsx";

const meta = { title: "Wizard/Screens/OpenRouter", tags: ["screen"], parameters: { layout: "fullscreen" } } satisfies Meta;
export default meta;
const check = { allowanceCents: 620, balanceCents: 1840, models: [
  { id: "openai/gpt-6.3-astra", name: "GPT-6.3 Astra · Low", maxCents: 72, questionCents: 1, recommended: true },
  { id: "mistralai/mistral-5-flash", name: "Mistral 5 Flash", maxCents: 80, questionCents: 2 },
] };
const save = fn(async (_value: object) => {});
export const ModelAndLimit: StoryObj<typeof meta> = {
  render: () => <SetupShell><OpenRouterModel check={check} initial={{ model: check.models[0].id, dailyCents: 100 }}
    onBack={fn()} onRefresh={async () => check} onSave={save} /></SetupShell>,
  play: async ({ canvasElement }) => {
    save.mockClear();
    const page = within(canvasElement);
    await expect(page.getByText("About $0.01 per question")).toBeVisible();
    await expect(page.queryByText(/Genius|per song/)).toBeNull();
    await expect(page.getByText("$6.20")).toBeVisible();
    await expect(page.getByText("$18.40")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Refresh models" }));
    const amount = page.getByRole("textbox", { name: /Daily limit/ });
    await userEvent.clear(amount);
    await expect(page.getByRole("button", { name: "Save" })).toBeDisabled();
    await userEvent.type(amount, "0.50");
    await expect(page.getByRole("button", { name: "Save" })).toBeDisabled();
    await expect(page.getByText(/at least \$0.72/i)).toBeVisible();
    await userEvent.clear(amount);
    await userEvent.type(amount, "1.00");
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    await expect(save).toHaveBeenCalledWith({ model: check.models[0].id, dailyCents: 100, maxCents: 72 });
  },
};
