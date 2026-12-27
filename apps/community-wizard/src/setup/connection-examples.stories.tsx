import { createSignal, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { KeyField } from "../../../web/src/shell/connection-key.tsx";
import { Button } from "../design-system.ts";
import { SetupHeading, SetupShell } from "./setup-shell.tsx";

// Layout examples only. These stories have no installed service ports.
const meta = { title: "Wizard/Screens/Key field examples", tags: ["screen"], parameters: { layout: "fullscreen" } } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

function Example(props: { name: string; label: string; ending: string; optional?: boolean }) {
  const [value, enter] = createSignal("");
  const [editing, replace] = createSignal(false);
  const keep = () => { enter(""); replace(false); };
  return <SetupShell>
    <SetupHeading title={props.name} onBack={keep} />
    <KeyField label={props.label} ending={props.ending} state={editing() ? "replacing" : "saved"}
      value={value()} onInput={enter} onKeep={keep} onReplace={() => replace(true)} />
    <div class="flex flex-wrap justify-end gap-3">
      <Button class="px-6" size="lg" variant="outline" disabled={editing()} onClick={fn()}>
        {props.optional ? "Disconnect" : "Check again"}
      </Button>
      <Show when={editing()}><Button class="px-7" size="lg" disabled={!value().trim()} onClick={keep}>Save</Button></Show>
    </div>
  </SetupShell>;
}

export const Speech: Story = {
  render: () => <Example name="ElevenLabs" label="ElevenLabs key" ending="9c1e" />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(page.queryByRole("button", { name: "Disconnect" })).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Replace" }));
    await expect(page.getByRole("button", { name: "Check again" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Save" })).toBeDisabled();
    await userEvent.type(page.getByLabelText(/ElevenLabs key/), "sample-only");
    await userEvent.click(page.getByRole("button", { name: "Keep the saved key" }));
    await expect(page.getByLabelText("Ends in 9c1e")).toBeVisible();
    await expect(page.queryByRole("button", { name: "Save" })).toBeNull();
    await expect(page.getByRole("button", { name: "Check again" })).toBeEnabled();
  },
};
export const Storage: Story = { render: () => <Example name="Storage" label="Filebase key" ending="2b3d" />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(page.getByRole("button", { name: "Check again" })).toBeEnabled();
    await expect(page.queryByRole("button", { name: "Disconnect" })).toBeNull();
  },
};
export const Telegram: Story = { render: () => <Example name="Telegram" label="Bot token" ending="6b2r" optional />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(page.getByRole("button", { name: "Disconnect" })).toBeEnabled();
    await expect(page.queryByRole("button", { name: "Save" })).toBeNull();
  },
};
