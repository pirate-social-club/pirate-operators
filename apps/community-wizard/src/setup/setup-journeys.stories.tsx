import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { createSignal, Show } from "solid-js";
import { AddressesPage, ConnectDomainPage, NamePage } from "./setup-pages.tsx";
import { ConnectHandshakePage, type HandshakeConnectRecord } from "./handshake-pages.tsx";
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
    await expect(await canvas.findByRole("heading", { name: "Domains" })).toBeVisible();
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
    await expect(await canvas.findByRole("heading", { name: "Domains" })).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Continue" })).toBeEnabled();
    await expect(canvas.getByRole("button", { name: `Change domain ${domain}` })).toBeVisible();
  },
};

function HandshakeJourney() {
  const [step, setStep] = createSignal<"initial" | "wrong" | "matched" | "done">("initial");
  const base: readonly HandshakeConnectRecord[] = [
    { type: "TXT", value: "verify=8c4a…6ef2" },
    { type: "GLUE4", value: "ns1.boys. 192.0.2.1" },
    { type: "GLUE4", value: "ns2.boys. 192.0.2.2" },
    { type: "DS", value: "41712 13 2 5d21ba37…b41fdcc8" },
  ];
  const rows = (): readonly HandshakeConnectRecord[] => {
    if (step() === "wrong") {
      return [
        { ...base[0]!, status: "matched" },
        { ...base[1]!, status: "mismatch" },
        { ...base[2]!, status: "matched" },
        { ...base[3]!, status: "matched" },
        { type: "NS", value: "ns1.oldhost.net.", status: "remove" },
      ];
    }
    if (step() === "matched") return base.map((record) => ({ ...record, status: "matched" }));
    return base;
  };
  return (
    <Show
      when={step() === "done"}
      fallback={
        <ConnectHandshakePage
          kind="tld"
          name="boys"
          onBack={() => setStep("done")}
          onCheck={() => setStep(step() === "initial" ? "wrong" : "matched")}
          onContinue={() => setStep("done")}
          records={rows()}
        />
      }
    >
      <AddressesPage domain={domain} handshakeName="club.boys" />
    </Show>
  );
}

export const ConnectHandshake: Story = {
  render: () => <HandshakeJourney />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("heading", { name: "Connect your Handshake TLD" })).toBeVisible();
    await expect(canvas.queryByRole("img", { name: "Matches" })).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: "Check" }));
    await expect(await canvas.findByRole("alert")).toHaveTextContent(
      "The marked records are wrong. Save the whole list again.",
    );
    await expect(canvas.getByText("Doesn’t match")).toBeVisible();
    await expect(canvas.getByText("Remove")).toBeVisible();
    await expect(canvas.queryByText("Found")).toBeNull();
    await expect(canvas.queryByRole("button", { name: /ns1\.oldhost\.net\./ })).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: "Check" }));
    await expect(await canvas.findByText("Handshake takes a few hours to confirm it.")).toBeVisible();
    await expect(canvas.getAllByRole("img", { name: "Matches" })).toHaveLength(4);
    await userEvent.click(canvas.getByRole("button", { name: "Continue" }));
    await expect(await canvas.findByRole("heading", { name: "Domains" })).toBeVisible();
  },
};
