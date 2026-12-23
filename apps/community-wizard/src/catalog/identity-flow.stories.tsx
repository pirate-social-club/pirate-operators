import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { IdentityPreview } from "./identity-preview.tsx";

const meta = {
  id: "wizard-flows-community-identity",
  title: "Wizard/Flows/Community identity (prototype)",
  tags: ["flow"],
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

// A real 1x1 PNG, so the previews decode like a chosen photo would.
const pixel = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="),
  (c) => c.charCodeAt(0),
);
const photo = (name: string) => new File([pixel], name, { type: "image/png" });

export const ChooseAvatarAndCover: Story = {
  render: () => <IdentityPreview start="name-images" />,
  play: async ({ canvasElement }) => {
    const screen = within(canvasElement);
    await expect(screen.getByRole("button", { name: "Add cover" })).toBeVisible();
    await expect(screen.getByRole("button", { name: "Add avatar" })).toBeVisible();

    const tooLarge = new File([new Uint8Array(10 * 1024 * 1024 + 1)], "harbor.png", { type: "image/png" });
    await userEvent.upload(screen.getByLabelText("Upload cover"), tooLarge);
    await expect(await screen.findByRole("alert")).toHaveTextContent("Choose an image up to 10 MB.");
    await expect(screen.getByRole("button", { name: "Add cover" })).toBeVisible();

    await userEvent.upload(screen.getByLabelText("Upload cover"), photo("harbor-cover.png"));
    await expect(await screen.findByRole("button", { name: "Change cover" })).toBeVisible();
    await expect(screen.queryByRole("alert")).toBeNull();

    await userEvent.upload(screen.getByLabelText("Upload avatar"), photo("harbor-avatar.png"));
    await expect(await screen.findByRole("button", { name: "Change avatar" })).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Remove cover" }));
    await expect(await screen.findByRole("button", { name: "Add cover" })).toBeVisible();

    const field = screen.getByRole("textbox", { name: "Community name" });
    await userEvent.clear(field);
    await userEvent.type(field, "Harbor Choir");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));

    await expect(await screen.findByRole("heading", { name: "Connect Telegram" })).toBeVisible();
    const profile = screen.getByRole("region", { name: "Bot profile" });
    await expect(within(profile).getByText("Harbor Choir")).toBeVisible();
    await expect(screen.getByText("Set your bot photo in BotFather.")).toBeVisible();
  },
};

export const NameStillRequired: Story = {
  render: () => <IdentityPreview start="name-images-added" />,
  play: async ({ canvasElement }) => {
    const screen = within(canvasElement);
    await userEvent.clear(screen.getByRole("textbox", { name: "Community name" }));
    await expect(screen.getByText("Your community")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    await expect(await screen.findByText("Enter a name.")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Remove avatar" }));
    await expect(await screen.findByRole("button", { name: "Add avatar" })).toBeVisible();
  },
};
