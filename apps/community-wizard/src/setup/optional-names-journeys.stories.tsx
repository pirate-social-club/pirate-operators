import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { createSignal, Match, Show, Switch } from "solid-js";
import { normalizeEnsMirrorName } from "./ens-mirror-model.ts";
import {
  retainNameDrafts,
  retainSkippedNames,
  savedNameDrafts,
  skippedNames,
  type NameKind,
  type OptionalName,
  type OptionalNames,
} from "./optional-names-model.ts";
import {
  EnsNamePage,
  HandshakeNamePage,
  HandshakePortsPage,
  NamesStatusPage,
  OptionalNamesPage,
} from "./optional-names.tsx";

// Ways optional names can fail the owner:
// 1. They block setup, or a skip is asked again after a reload.
// 2. A reload loses an entered name, or keeps an old check as if it were new.
// 3. Setup says "Connected" or offers Publish before the community is online.
// 4. Something other than one click on Publish publishes.
// The checks are scripted. Nothing reads DNS or ENS, and nothing is published.
const meta = {
  title: "Wizard/Flows/Optional names",
  tags: ["flow"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const domain = "music.example";

function Setup(props: { reload: () => void }) {
  const saved = savedNameDrafts(domain);
  const [names, setNames] = createSignal<OptionalNames>(saved);
  const [page, setPage] = createSignal<NameKind | "list" | "next">(skippedNames(domain) ? "next" : "list");
  const [open, setOpen] = createSignal(false);
  const [result, setResult] = createSignal<"missing">();
  const [closed, setClosed] = createSignal(false);
  const [online, setOnline] = createSignal(false);
  const [published, setPublished] = createSignal(0);
  const save = (kind: NameKind, value: OptionalName) => {
    const next = { ...names(), [kind]: value };
    setNames(next);
    retainNameDrafts(domain, next);
  };
  const go = (next: NameKind | "list" | "next") => {
    setResult(undefined);
    setPage(next);
  };
  // The first check finds nothing; the second one matches.
  const check = (kind: NameKind) => {
    if (!result()) return setResult("missing");
    save(kind, { name: names()[kind]!.name, stage: "checked" });
    if (kind === "hns") go("list");
  };
  const validEns = () => normalizeEnsMirrorName(names().ens?.name ?? "");
  return (
    <>
      <Switch>
        <Match when={page() === "list"}>
          <OptionalNamesPage
            domain={domain}
            names={names()}
            onContinue={() => go("next")}
            onOpen={go}
            onSkip={() => {
              retainSkippedNames(domain);
              go("next");
            }}
          />
        </Match>
        <Match when={page() === "hns" && !open()}>
          <HandshakePortsPage
            onCheck={() => (closed() ? setOpen(true) : setClosed(true))}
            onLater={() => go("list")}
            stillClosed={closed()}
          />
        </Match>
        <Match when={page() === "hns"}>
          <HandshakeNamePage
            domain={domain}
            name={names().hns?.name ?? ""}
            onCheck={() => check("hns")}
            onInput={(name) => save("hns", { name, stage: "draft" })}
            onLater={() => go("list")}
            records={
              names().hns?.name
                ? [
                    { type: "A", at: names().hns!.name, value: "192.0.2.24" },
                    { type: "TLSA", at: `_443._tcp.${names().hns!.name}`, value: `3 1 1 ${"ab".repeat(32)}` },
                  ]
                : undefined
            }
            result={result()}
          />
        </Match>
        <Match when={page() === "ens"}>
          <EnsNamePage
            checked={names().ens?.stage === "checked"}
            error={names().ens?.name && !validEns() ? "Enter a name like soundroom.eth." : undefined}
            name={names().ens?.name ?? ""}
            onCheck={() => check("ens")}
            onContinue={() => go("list")}
            onInput={(name) => save("ens", { name, stage: "draft" })}
            onLater={() => go("list")}
            records={validEns() ? [{ type: "Content", at: "IPNS", value: "ipns://k51…example" }] : undefined}
            result={result()}
          />
        </Match>
        <Match when={page() === "next"}>
          <NamesStatusPage
            domain={domain}
            names={names()}
            online={online()}
            onManage={() => go("list")}
            onOpen={go}
            onPublish={() => {
              setPublished((count) => count + 1);
              save("ens", { name: names().ens!.name, stage: "published" });
            }}
          />
        </Match>
      </Switch>
      <aside aria-label="Test controls" class="fixed bottom-2 start-2 flex gap-2 text-sm">
        <button onClick={props.reload} type="button">Reload</button>
        <button onClick={() => setOnline(true)} type="button">Go online</button>
        <output aria-label="Times published">{published()}</output>
      </aside>
    </>
  );
}

/** Remounting drops everything the page held, as a browser reload does. */
function Reloadable() {
  sessionStorage.clear();
  const [mounted, setMounted] = createSignal(true);
  return (
    <Show when={mounted()}>
      <Setup
        reload={() => {
          setMounted(false);
          setTimeout(() => setMounted(true));
        }}
      />
    </Show>
  );
}

export const SkipStaysSkipped: Story = {
  render: () => <Reloadable />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByRole("button", { name: "Continue" })).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: "Add an ENS name" }));
    await userEvent.type(await canvas.findByRole("textbox", { name: "ENS name" }), "soundroom.eth");
    await userEvent.click(canvas.getByRole("button", { name: "Finish later" }));
    await expect(await canvas.findByRole("button", { name: "Finish adding soundroom.eth" })).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "Continue" })).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: "Skip for now" }));
    await expect(await canvas.findByRole("heading", { name: "Community status" })).toBeVisible();

    await userEvent.click(canvas.getByRole("button", { name: "Reload" }));
    await expect(await canvas.findByRole("heading", { name: "Community status" })).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Finish adding soundroom.eth" })).toBeVisible();
  },
};

export const AddHandshake: Story = {
  render: () => <Reloadable />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Add a Handshake name" }));
    await userEvent.click(await canvas.findByRole("button", { name: "Check again" }));
    await expect(await canvas.findByRole("alert")).toHaveTextContent("still blocks ports");
    await userEvent.click(canvas.getByRole("button", { name: "Check again" }));
    const field = await canvas.findByRole("textbox", { name: "Handshake name" });
    await expect(canvas.getByRole("button", { name: "Check records" })).toBeDisabled();
    await userEvent.type(field, "listen.soundroom");
    await expect(canvas.getByText("TLSA · _443._tcp.listen.soundroom")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Check records" }));
    await expect(await canvas.findByRole("heading", { name: "Records not found yet" })).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Check again" }));
    await expect(await canvas.findByText("Records found")).toBeVisible();
    await expect(canvas.queryByText("Connected")).toBeNull();
    await expect(canvas.queryByRole("button", { name: "Skip for now" })).toBeNull();
    await expect(canvas.getByRole("button", { name: "Continue" })).toBeEnabled();

    await userEvent.click(canvas.getByRole("button", { name: "Reload" }));
    await expect(await canvas.findByRole("button", { name: "Finish adding listen.soundroom" })).toBeVisible();
    await expect(canvas.queryByText("Records found")).toBeNull();
  },
};

export const PublishFromOnlineStatus: Story = {
  render: () => <Reloadable />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const noPublish = async () => {
      await expect(canvas.queryByRole("button", { name: "Publish" })).toBeNull();
      await expect(canvas.getByLabelText("Times published")).toHaveTextContent("0");
    };
    await userEvent.click(canvas.getByRole("button", { name: "Add an ENS name" }));
    const field = await canvas.findByRole("textbox", { name: "ENS name" });
    await userEvent.type(field, "soundroom");
    await expect(await canvas.findByText("Enter a name like soundroom.eth.")).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Check content record" })).toBeDisabled();
    await userEvent.type(field, ".eth");
    await userEvent.click(canvas.getByRole("button", { name: "Check content record" }));
    await expect(await canvas.findByRole("alert")).toHaveTextContent("Not found yet");
    await userEvent.click(canvas.getByRole("button", { name: "Check again" }));
    await expect(await canvas.findByRole("heading", { name: "ENS name checked" })).toBeVisible();
    await noPublish();
    await userEvent.click(canvas.getByRole("button", { name: "Continue" }));
    await expect(await canvas.findByRole("heading", { name: "Your addresses" })).toBeVisible();
    await noPublish();
    await userEvent.click(canvas.getByRole("button", { name: "Continue" }));
    await expect(await canvas.findByText("Your community isn’t online yet.")).toBeVisible();
    await noPublish();

    await userEvent.click(canvas.getByRole("button", { name: "Go online" }));
    const publish = await canvas.findByRole("button", { name: "Publish" });
    await expect(canvas.getByLabelText("Times published")).toHaveTextContent("0");
    await expect(canvas.queryByRole("checkbox")).toBeNull();
    await userEvent.click(publish);
    await expect(await canvas.findByText("Published")).toBeVisible();
    await expect(canvas.getByLabelText("Times published")).toHaveTextContent("1");
  },
};
