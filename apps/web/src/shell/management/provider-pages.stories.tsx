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
  const failures: ("rejected" | "offline")[] = ["rejected", "offline"];
  const providers = previewProviders(() => failures.shift());
  return <Management providers={providers} start={props.start} />;
}

export const Genius: Story = {
  render: () => <Owner start="genius" />,
  play: async ({ canvasElement }) => {
    const page = within(within(canvasElement).getByRole("main"));
    const field = await page.findByLabelText(/Client access token/, { selector: "input" });
    await expect(page.queryByRole("button", { name: "Skip" })).toBeNull();
    for (const reason of ["Genius didn’t accept this token.", "Couldn’t reach Genius. Paste the token again."]) {
      await userEvent.type(field, "sample-only-1x3p");
      await userEvent.click(page.getByRole("button", { name: "Save" }));
      await expect(await page.findByText(reason)).toBeVisible();
      await expect(field).toHaveValue("");
      await expect(canvasElement.textContent).not.toContain("1x3p");
    }
    await userEvent.type(field, "short");
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    await expect(await page.findByLabelText("Saved key")).toBeVisible();
    await expect(page.queryByText(/hort/)).toBeNull();
    await expect(page.queryByRole("button", { name: "Save" })).toBeNull();
    await userEvent.click(await page.findByRole("button", { name: "Replace" }));
    await expect(await page.findByLabelText(/Client access token/, { selector: "input" })).toHaveFocus();
    await userEvent.click(page.getByRole("button", { name: "Keep the saved key" }));
    await expect(await page.findByRole("button", { name: "Replace" })).toHaveFocus();
    await userEvent.click(await page.findByRole("button", { name: "Disconnect" }));
    await expect(await page.findByRole("heading", { name: "Disconnect Genius?" })).toBeInTheDocument();
    const cancel = page.queryByRole("button", { name: "Cancel" });
    if (window.innerWidth < 768) {
      await expect(cancel).toBeNull();
      await userEvent.click(within(canvasElement).getByRole("button", { name: "Back" }));
    } else {
      await expect(cancel).toBeVisible();
      cancel!.focus();
      await userEvent.keyboard("{Enter}");
    }
    await expect(await page.findByLabelText("Saved key")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Disconnect" }));
    await userEvent.click(await page.findByRole("button", { name: "Disconnect" }));
    await expect(await page.findByLabelText(/Client access token/, { selector: "input" })).toHaveValue("");
    await expect(page.queryByText(/OpenRouter/)).toBeNull();
  },
};
export const Router: Story = {
  render: () => <Owner start="openrouter" />,
  play: async ({ canvasElement }) => {
    const page = within(within(canvasElement).getByRole("main"));
    const field = await page.findByLabelText(/OpenRouter key/, { selector: "input" });
    await expect(page.queryByRole("button", { name: "Skip" })).toBeNull();
    for (const reason of ["OpenRouter didn’t accept this key.", "Couldn’t reach OpenRouter. Paste the key again."]) {
      await userEvent.type(field, "sample-only-1x3p");
      await userEvent.click(page.getByRole("button", { name: "Check" }));
      await expect(await page.findByText(reason)).toBeVisible();
      await expect(field).toHaveValue("");
      await expect(canvasElement.textContent).not.toContain("1x3p");
    }
    for (const value of ["short", "sample-only-end!"]) {
      await userEvent.type(page.getByLabelText(/OpenRouter key/, { selector: "input" }), value);
      await userEvent.click(page.getByRole("button", { name: "Check" }));
      await expect(await page.findByLabelText("Checked key")).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Clear checked key" }));
      await expect(await page.findByLabelText(/OpenRouter key/, { selector: "input" })).toHaveValue("");
    }
    await userEvent.type(page.getByLabelText(/OpenRouter key/, { selector: "input" }), "fixture-key");
    await userEvent.click(page.getByRole("button", { name: "Check" }));
    await expect(await page.findByRole("button", { name: "Save" })).toBeDisabled();
    await expect(page.queryByRole("button", { name: "Replace" })).toBeNull();
    await expect(page.getByRole("button", { name: "Clear checked key" })).toHaveFocus();
    await expect(page.getByLabelText("Checked key, ends in -key")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Model, Choose a model" }));
    await userEvent.click(await page.findByRole("button", { name: /Studio low/ }));
    await expect(await page.findByText("About $0.01 per question")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    await expect(await page.findByText("Credit at last save")).toBeVisible();
    await expect(await page.findByLabelText("Ends in -key")).toBeVisible();
    await expect(page.getByRole("button", { name: "Save" })).toBeDisabled();
    const amount = await page.findByRole("textbox", { name: /Daily limit/ });
    await userEvent.clear(amount);
    await userEvent.type(amount, "1.50");
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    await expect(page.getByRole("button", { name: "Disconnect" })).toBeEnabled();
    await expect(page.queryByRole("alert")).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Replace" }));
    await expect(await page.findByRole("button", { name: "Model, Studio low" })).toBeDisabled();
    await expect(page.getByRole("textbox", { name: /Daily limit/ })).toBeDisabled();
    await expect(page.getByText("Credit at last save")).toBeVisible();
    await userEvent.click(await page.findByRole("button", { name: "Keep the saved key" }));
    await expect(await page.findByDisplayValue("1.50")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Refresh" }));
    await expect(await page.findByText("Credit at last check")).toBeVisible();
    await expect(page.getByRole("button", { name: "Save" })).toBeDisabled();
    await expect(page.queryByText(/Genius/)).toBeNull();
  },
};
