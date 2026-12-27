import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { previewProviders } from "../../../web/src/shell/management/provider-preview.ts";
import { ProviderSetup } from "./provider-setup.tsx";

const meta = {
  title: "Wizard/Flows/Independent connections", tags: ["flow"], parameters: { layout: "fullscreen" },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;
function Setup() {
  const providers = previewProviders();
  return <ProviderSetup providers={providers} onBack={fn()} />;
}
export const TokenFirst: Story = {
  render: () => <Setup />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await userEvent.click(await page.findByRole("button", { name: /Genius.*Not connected/ }));
    await userEvent.type(await page.findByLabelText(/Client access token/), "fixture-token");
    await expect(page.queryByText(/OpenRouter/)).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    await expect(await page.findByLabelText("Ends in oken")).toBeVisible();
    await expect(page.queryByRole("button", { name: "Save" })).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Disconnect" }));
    await expect(await page.findByRole("heading", { name: "Disconnect Genius?" })).toBeVisible();
    await expect(page.queryByRole("button", { name: "Cancel" })).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Back" }));
    await expect(await page.findByLabelText("Ends in oken")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Back" }));
    await expect(await page.findByRole("button", { name: /Genius.*Connected/ })).toBeVisible();
    await expect(await page.findByRole("button", { name: /OpenRouter.*Not connected/ })).toBeVisible();
  },
};
export const KeyFirst: Story = {
  render: () => <Setup />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await userEvent.click(await page.findByRole("button", { name: /OpenRouter.*Not connected/ }));
    await userEvent.type(await page.findByLabelText(/OpenRouter key/), "fixture-key");
    await userEvent.click(page.getByRole("button", { name: "Check" }));
    await expect(await page.findByRole("button", { name: "Save" })).toBeDisabled();
    await expect(page.getByLabelText("Checked key, ends in -key")).toBeVisible();
    await expect(page.queryByRole("button", { name: "Replace" })).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Model, Choose a model" }));
    await userEvent.click(await page.findByRole("button", { name: /Studio low/ }));
    await expect(page.queryByText(/Genius/)).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    await expect(await page.findByText("Credit at last save")).toBeVisible();
    await expect(await page.findByLabelText("Ends in -key")).toBeVisible();
    await expect(page.getByDisplayValue("1.00")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Disconnect" }));
    await expect(await page.findByRole("heading", { name: "Disconnect OpenRouter?" })).toBeVisible();
    await expect(page.queryByRole("button", { name: "Cancel" })).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Back" }));
    await expect(await page.findByText("Credit at last save")).toBeVisible();
  },
};
