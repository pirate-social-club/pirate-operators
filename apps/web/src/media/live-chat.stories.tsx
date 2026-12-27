import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { untrack } from "solid-js";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { localChat } from "../../test/live-chat-fixture.ts";
import { createLiveChatView, LiveChatField, LiveChatMessages, LiveChatPanel } from "./live-chat.tsx";
import { liveChatWords } from "./live-chat-locale.ts";

/** The chat by itself. How it lies on a live is in Live → Screens → Watch and Live → Flows → Broadcast. */
function ChatFixture(props: { readonly picture?: boolean; readonly locale?: "en" | "ar"; readonly signedOut?: boolean; readonly answer?: "too-fast" | "failed" }) {
  const { signedOut, answer, locale = "en" } = untrack(() => ({ signedOut: props.signedOut, answer: props.answer, locale: props.locale }));
  const local = localChat({ signedOut, answer });
  const view = createLiveChatView(), words = liveChatWords(locale);
  let turn = 0;
  const another = () => local.say("kite.pirate", `Message ${turn += 1}`);
  return (
    <div class="grid justify-items-start gap-6 bg-background p-6 text-foreground" lang={locale} dir={locale === "ar" ? "rtl" : "ltr"}>
      {props.picture
        ? (
          <div class="grid w-[294px] gap-4 bg-neutral-800 p-4">
            <LiveChatMessages chat={local.chat} class="max-h-60" picture view={view} words={words} />
            <LiveChatField chat={local.chat} picture view={view} words={words} />
          </div>
        )
        : <LiveChatPanel chat={local.chat} class="h-[480px] w-[340px]" view={view} words={words} />}
      <button class="text-sm text-muted-foreground" onClick={another} type="button">Another viewer writes</button>
    </div>
  );
}

const meta = {
  title: "Live/Parts/Chat",
  tags: ["part"],
  component: ChatFixture,
} satisfies Meta<typeof ChatFixture>;
export default meta;
type Story = StoryObj<typeof meta>;

const write = async (canvasElement: HTMLElement, text: string) => {
  const canvas = within(canvasElement), field = canvas.getByRole("textbox", { name: "Say something" });
  await userEvent.type(field, text);
  await userEvent.click(canvas.getByRole("button", { name: "Send" }));
  return { canvas, field };
};

/** Sent text leaves the field, and the field keeps the focus for the next message. */
export const Panel: Story = {
  play: async ({ canvasElement }) => {
    const { canvas, field } = await write(canvasElement, "See https://example.com <b>now</b>");
    const log = canvas.getByRole("log", { name: "Chat" });
    // Plain text: neither a link nor markup.
    await expect(await within(log).findByText("See https://example.com <b>now</b>")).toBeVisible();
    await expect(within(log).queryByRole("link")).toBeNull();
    await expect(field).toHaveValue("");
    await expect(field).toHaveFocus();
    await expect(canvas.queryByRole("button", { name: "Send" })).toBeNull();
    await expect(within(log).getAllByText("Host")).toHaveLength(1);
  },
};

/** New messages do not move somebody who reads back. Their own brings them to the newest. */
export const ReadingBack: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement), log = canvas.getByRole("log", { name: "Chat" });
    const more = canvas.getByRole("button", { name: "Another viewer writes" });
    const left = () => log.scrollHeight - log.clientHeight - log.scrollTop;
    for (let count = 0; count < 12; count += 1) await userEvent.click(more);
    await waitFor(() => expect(left()).toBeLessThan(2));
    log.scrollTop = 0;
    log.dispatchEvent(new Event("scroll"));
    await userEvent.click(more);
    await expect(await within(log).findByText("Message 13")).toBeInTheDocument();
    await expect(log.scrollTop).toBe(0);
    await write(canvasElement, "Here again");
    await waitFor(() => expect(left()).toBeLessThan(2));
    // At 50 the oldest leaves as the newest comes.
    for (let count = 0; count < 40; count += 1) more.click();
    await expect(await within(log).findByText("Message 53")).toBeInTheDocument();
    await expect(within(log).queryByText("Sound is great tonight")).toBeNull();
    await userEvent.click(more);
    await expect(await within(log).findByText("Message 54")).toBeInTheDocument();
    await waitFor(() => expect(left()).toBeLessThan(2));
  },
};

export const OnPicture: Story = { args: { picture: true } };

/** The text stays until it is sent. Changing it takes the message away. */
export const NotSent: Story = {
  args: { picture: true, answer: "failed" },
  play: async ({ canvasElement }) => {
    const { canvas, field } = await write(canvasElement, "Is the album out too?");
    await expect(await canvas.findByRole("alert")).toHaveTextContent("Couldn’t send. Try again.");
    await expect(field).toHaveValue("Is the album out too?");
    await userEvent.type(field, "!");
    await expect(canvas.queryByRole("alert")).toBeNull();
  },
};

export const TooFast: Story = {
  args: { answer: "too-fast" },
  play: async ({ canvasElement }) => {
    const { canvas, field } = await write(canvasElement, "Again");
    await expect(await canvas.findByRole("alert")).toHaveTextContent("Wait a few seconds.");
    await expect(field).toHaveValue("Again");
  },
};

export const SignedOut: Story = {
  args: { signedOut: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("button", { name: "Sign in to chat" })).toBeEnabled();
    await expect(canvas.queryByRole("textbox")).toBeNull();
    await expect(canvas.getByRole("log", { name: "Chat" })).toHaveTextContent("Is this the new one?");
  },
};

export const Arabic: Story = {
  args: { locale: "ar" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.type(canvas.getByRole("textbox", { name: "اكتب شيئًا" }), "ليلة جميلة");
    await expect(canvas.getByRole("button", { name: "إرسال" })).toBeVisible();
    await expect(canvas.getByText("المضيف")).toBeVisible();
  },
};
