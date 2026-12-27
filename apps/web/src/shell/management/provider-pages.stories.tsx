import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { Management } from "./provider-management-fixture.tsx";
import { previewProviders } from "./provider-preview.ts";

const meta = {
  title: "Community/Flows/Independent connections", tags: ["flow"], parameters: { layout: "fullscreen" },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;
function Owner(props: { start: "genius" | "openrouter" }) {
  const providers = previewProviders();
  return <Management providers={providers} start={props.start} />;
}

export const Genius: Story = {
  render: () => <Owner start="genius" />,
  play: async ({ canvasElement }) => {
    const page = within(within(canvasElement).getByRole("main"));
    await userEvent.type(await page.findByLabelText(/Client access token/, { selector: "input" }), "short");
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    await expect(await page.findByLabelText("Saved key")).toBeVisible();
    await expect(page.queryByText(/hort/)).toBeNull();
    await userEvent.click(await page.findByRole("button", { name: "Replace" }));
    await expect(await page.findByLabelText(/Client access token/, { selector: "input" })).toHaveFocus();
    await userEvent.click(page.getByRole("button", { name: "Keep the saved key" }));
    await expect(await page.findByRole("button", { name: "Replace" })).toHaveFocus();
    await userEvent.click(await page.findByRole("button", { name: "Disconnect" }));
    await userEvent.click(page.getByRole("button", { name: "Disconnect" }));
    await expect(await page.findByLabelText(/Client access token/, { selector: "input" })).toHaveValue("");
    await expect(page.queryByText(/OpenRouter/)).toBeNull();
  },
};
export const Router: Story = {
  render: () => <Owner start="openrouter" />,
  play: async ({ canvasElement }) => {
    const page = within(within(canvasElement).getByRole("main"));
    await userEvent.type(await page.findByLabelText(/OpenRouter key/), "fixture-key");
    await userEvent.click(page.getByRole("button", { name: "Check" }));
    await expect(await page.findByRole("button", { name: "Save" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Replace" })).toHaveFocus();
    await userEvent.click(page.getByRole("button", { name: "Model, Choose a model" }));
    await userEvent.click(await page.findByRole("button", { name: /Studio low/ }));
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    await expect(await page.findByLabelText("Ends in -key")).toBeVisible();
    await expect(page.getByRole("button", { name: "Save" })).toBeDisabled();
    const amount = await page.findByRole("textbox", { name: /Daily limit/ });
    await userEvent.clear(amount);
    await userEvent.type(amount, "1.50");
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    await expect(page.getByRole("button", { name: "Disconnect" })).toBeEnabled();
    await expect(page.queryByRole("alert")).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Replace" }));
    await userEvent.click(await page.findByRole("button", { name: "Keep the saved key" }));
    await expect(await page.findByDisplayValue("1.50")).toBeVisible();
    await expect(page.getByRole("button", { name: "Save" })).toBeDisabled();
    await expect(page.queryByText(/Genius/)).toBeNull();
  },
};
