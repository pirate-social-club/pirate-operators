import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { createSignal, Show } from "solid-js";
import { AddressesPage, ConnectDomainPage, NamePage } from "./setup-pages.tsx";
import { SetupNav } from "./setup-shell.tsx";
import { domain, records } from "./setup-story-fixtures.ts";

const meta = {
  title: "Wizard/Flows/Community setup",
  tags: ["flow"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

// Local drafts and scripted DNS responses only. The installed browser tests
// cover persisted selections, verification and the runner's navigation rules.
function NameJourney() {
  const [name, setName] = createSignal("");
  const [addresses, setAddresses] = createSignal(false);
  const [empty, setEmpty] = createSignal(false);
  return (
    <SetupNav value={{ canOpen: (step) => step === "name", open: () => setAddresses(false) }}>
      <Show
        when={addresses()}
        fallback={
          <NamePage
            error={empty() ? "empty" : undefined}
            value={name()}
            onInput={(value) => {
              setName(value);
              setEmpty(false);
            }}
            onContinue={() => name().trim() ? setAddresses(true) : setEmpty(true)}
          />
        }
      >
        <AddressesPage />
      </Show>
    </SetupNav>
  );
}

export const RevisitName: Story = {
  render: () => <NameJourney />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Continue" }));
    await expect(await canvas.findByText("Enter a name.")).toBeVisible();
    await userEvent.type(canvas.getByRole("textbox", { name: "Community name" }), "Harbor Lights");
    await userEvent.click(canvas.getByRole("button", { name: "Continue" }));
    await expect(await canvas.findByRole("heading", { name: "Addresses" })).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Continue" })).toBeDisabled();
    await userEvent.click(canvas.getByRole("button", { name: "Name" }));
    await expect(await canvas.findByRole("textbox", { name: "Community name" })).toHaveValue("Harbor Lights");
  },
};

function DomainJourney() {
  const [result, setResult] = createSignal<"initial" | "missing" | "verified">("initial");
  return (
    <Show
      when={result() === "verified"}
      fallback={
        <ConnectDomainPage
          domain={domain}
          records={records.map((record) => (result() === "missing" ? { ...record, status: "not-found" as const } : record))}
          onCheck={() => setResult(result() === "initial" ? "missing" : "verified")}
        />
      }
    >
      <AddressesPage domain={domain} onEdit={() => setResult("initial")} />
    </Show>
  );
}

export const RetryDomainCheck: Story = {
  render: () => <DomainJourney />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Check" }));
    await expect((await canvas.findAllByRole("status"))[0]).toHaveTextContent("Not found yet");
    await userEvent.click(canvas.getByRole("button", { name: "Check" }));
    await expect(await canvas.findByRole("heading", { name: "Addresses" })).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Continue" })).toBeEnabled();
    await expect(canvas.getByRole("button", { name: `Change domain ${domain}` })).toBeVisible();
  },
};
