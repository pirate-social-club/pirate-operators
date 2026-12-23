import { createSignal } from "solid-js";
import { expect, userEvent, within } from "storybook/test";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { ApprovalSummary, RecordRow } from "./setup-pages.tsx";
import { CopyButton, SetupAlert, SetupField, SetupKeyForm, SetupRail, SetupShell } from "./setup-shell.tsx";
import { installRows, records } from "./setup-story-fixtures.ts";

const meta = {
  title: "Wizard/Parts/Setup",
  tags: ["part"],
  parameters: { layout: "padded" },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const Shell: Story = {
  parameters: { layout: "fullscreen" },
  render: () => <SetupShell step="name"><h1>Name your community</h1></SetupShell>,
};
export const StepNavigation: Story = { render: () => <SetupRail step="storage" /> };
export const CopyRecord: StoryObj<typeof CopyButton> = {
  args: { label: "value", value: records[0].value },
  render: (args) => <CopyButton label={args.label} value={args.value} />,
};
export const DnsRecord: Story = {
  render: () => <RecordRow copy label="Name" value={records[0].name} />,
};
export const Approval: Story = { render: () => <ApprovalSummary rows={installRows} /> };
export const RecoveryAlert: Story = {
  render: () => <SetupAlert>Couldn’t check right now.</SetupAlert>,
};
export const CredentialForm: Story = {
  render: () => (
    <div class="flex max-w-[560px] flex-col gap-5">
      <SetupKeyForm
        title="Connect storage"
        line={{
          before: "Create a bucket in ",
          link: { label: "Filebase", href: "https://console.filebase.com/keys/api" },
          after: ", then copy its key from Access Keys.",
        }}
        label="Filebase key"
        value=""
        action="Save"
      />
    </div>
  ),
};

export const CommunityName: Story = {
  render: () => {
    const [name, setName] = createSignal("");
    return (
      <div class="max-w-[560px]">
        <SetupField
          label="Community name"
          value={name()}
          error={name().trim() ? undefined : "Enter a name."}
          onInput={setName}
        />
      </div>
    );
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const field = canvas.getByRole("textbox", { name: "Community name" });
    await expect(canvas.getByText("Enter a name.")).toBeVisible();
    await userEvent.type(field, "Harbor Collective");
    await expect(field).toHaveValue("Harbor Collective");
    await expect(canvas.queryByText("Enter a name.")).not.toBeInTheDocument();
  },
};
