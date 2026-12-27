import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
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
    const root = within(canvasElement.ownerDocument.body);
    const question = within(await root.findByRole("dialog", { name: "Disconnect Genius?" }));
    await expect(question.getByRole("heading", { name: "Disconnect Genius?" })).toBeVisible();
    const cancel = question.getByRole("button", { name: "Cancel" });
    await waitFor(() => expect(cancel).toHaveFocus());
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(root.queryByRole("dialog")).toBeNull());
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
    const amount = page.getByRole("textbox", { name: /Daily limit/ });
    await userEvent.clear(amount);
    await userEvent.type(amount, "1.75");
    const trigger = page.getByRole("button", { name: "Disconnect" });
    await userEvent.click(trigger);
    const root = within(canvasElement.ownerDocument.body);
    const panel = await root.findByRole("dialog", { name: "Disconnect OpenRouter?" });
    const question = within(panel);
    await waitFor(() => expect(question.getByRole("button", { name: "Cancel" })).toHaveFocus());
    await expect(question.getByRole("button", { name: "Disconnect" })).toBeEnabled();
    await waitFor(() => {
      const box = panel.getBoundingClientRect();
      if (window.innerWidth < 640) expect(Math.abs(box.bottom - window.innerHeight)).toBeLessThan(1);
      else expect(Math.abs(box.top + box.height / 2 - window.innerHeight / 2)).toBeLessThan(1);
    });
    await expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
    await expect(panel.getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth);
    await expect(amount).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(trigger).toHaveFocus());
    await expect(amount).toHaveValue("1.75");
    await expect(await page.findByText("Credit at last save")).toBeVisible();
  },
};
