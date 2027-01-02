import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { Management } from "./provider-management-fixture.tsx";
import { previewProviders } from "./provider-preview.ts";

const meta = {
  title: "Community/Flows/Independent connections", tags: ["flow", "planned"], parameters: { layout: "fullscreen" },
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
    const root = within(canvasElement.ownerDocument.body);
    const question = within(await root.findByRole("dialog", { name: "Disconnect Genius?" }));
    await expect(question.getByRole("heading", { name: "Disconnect Genius?" })).toBeVisible();
    const cancel = question.getByRole("button", { name: "Cancel" });
    await waitFor(() => expect(cancel).toHaveFocus());
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(root.queryByRole("dialog")).toBeNull());
    await expect(await page.findByLabelText("Saved key")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Disconnect" }));
    const confirm = within(await root.findByRole("dialog", { name: "Disconnect Genius?" }));
    await userEvent.click(confirm.getByRole("button", { name: "Disconnect" }));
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
    const draft = page.getByRole("textbox", { name: /Daily limit/ });
    await userEvent.clear(draft);
    await userEvent.type(draft, "1.75");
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
    await expect(draft).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(trigger).toHaveFocus());
    await expect(draft).toHaveValue("1.75");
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
