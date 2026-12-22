import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { createSignal, Match, Show, Switch } from "solid-js";
import { validOptionalName, type NameKind, type NameStage, type OptionalNames } from "./optional-names-model.ts";
import {
  EnsRecordPage,
  HandshakeRecordsPage,
  NamesStatusPage,
  OptionalNamePage,
  OptionalNamesPage,
} from "./optional-names.tsx";

// Ways optional names can fail the owner:
// 1. They block setup, or setup asks for more than the name.
// 2. Status offers records or Publish before the community is online.
// 3. Something other than one click on Publish publishes.
// 4. A screen reader still hears "Copy" after the value was copied.
// Saving, checks and publishing are scripted. The server test covers what
// survives a closed tab or a restart.
const meta = {
  title: "Wizard/Flows/Optional names",
  tags: ["flow"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const domain = "music.example";
type Page = { at: "list" | "status" } | { at: "name" | "records"; kind: NameKind };

function Journey() {
  const [names, setNames] = createSignal<OptionalNames>({});
  const [page, setPage] = createSignal<Page>({ at: "list" });
  const [setup, setSetup] = createSignal(true);
  const [draft, setDraft] = createSignal("");
  const [invalid, setInvalid] = createSignal(false);
  const [missing, setMissing] = createSignal(false);
  const [online, setOnline] = createSignal(false);
  const [published, setPublished] = createSignal(0);
  const home = () => setPage({ at: setup() ? "list" : "status" });
  const naming = () => {
    const current = page();
    return current.at === "name" ? current : undefined;
  };
  const records = () => {
    const current = page();
    return current.at === "records" ? current : undefined;
  };
  const edit = (kind: NameKind) => {
    setDraft(names()[kind]?.name ?? "");
    setInvalid(false);
    setPage({ at: "name", kind });
  };
  const put = (kind: NameKind, name: string, stage: NameStage) =>
    setNames({ ...names(), [kind]: { name, stage } });
  const finish = () => {
    setSetup(false);
    setPage({ at: "status" });
  };
  // The first check finds nothing; the second one matches.
  const check = (kind: NameKind) => {
    if (!missing()) return setMissing(true);
    put(kind, names()[kind]!.name, "connected");
    home();
  };
  return (
    <>
      <Switch>
        <Match when={page().at === "list"}>
          <OptionalNamesPage domain={domain} names={names()} onContinue={finish} onOpen={edit} onSkip={finish} />
        </Match>
        <Match when={naming()}>
          {(current) => (
            <OptionalNamePage
              error={invalid() ? "invalid" : undefined}
              kind={current().kind}
              name={draft()}
              onBack={home}
              onInput={(value) => {
                setDraft(value);
                setInvalid(false);
              }}
              onSave={() => {
                const { kind } = current();
                const name = validOptionalName(kind, draft());
                if (!name) return setInvalid(true);
                put(kind, name, "added");
                home();
              }}
              status={!setup()}
            />
          )}
        </Match>
        <Match when={records()}>
          {(current) => (
            <Show
              when={current().kind === "hns"}
              fallback={
                <EnsRecordPage
                  name={names().ens!.name}
                  onCheck={() => check("ens")}
                  records={[{ type: "Content", at: "IPNS", value: "ipns://k51…example" }]}
                  result={missing() ? "missing" : undefined}
                />
              }
            >
              <HandshakeRecordsPage
                name={names().hns!.name}
                onCheck={() => check("hns")}
                records={[
                  { type: "A", at: names().hns!.name, value: "192.0.2.24" },
                  { type: "TLSA", at: `_443._tcp.${names().hns!.name}`, value: `3 1 1 ${"ab".repeat(32)}` },
                ]}
                result={missing() ? "missing" : undefined}
              />
            </Show>
          )}
        </Match>
        <Match when={page().at === "status"}>
          <NamesStatusPage
            domain={domain}
            names={names()}
            onEdit={edit}
            onOpen={(kind) => {
              setMissing(false);
              setPage({ at: "records", kind });
            }}
            onPublish={() => {
              setPublished((count) => count + 1);
              put("ens", names().ens!.name, "published");
            }}
            online={online()}
          />
        </Match>
      </Switch>
      <aside aria-label="Test controls" class="fixed bottom-2 start-2 flex gap-2 text-sm">
        <button onClick={() => setOnline(true)} type="button">Go online</button>
        <output aria-label="Times published">{published()}</output>
      </aside>
    </>
  );
}

export const Skip: Story = {
  render: () => <Journey />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByRole("button", { name: "Continue" })).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: "Skip for now" }));
    await expect(await canvas.findByRole("heading", { name: "Community status" })).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Add an ENS name" })).toBeEnabled();
  },
};

export const ConnectHandshake: Story = {
  render: () => <Journey />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Add a Handshake name" }));
    const field = await canvas.findByRole("textbox", { name: "Handshake name" });
    await userEvent.type(field, "soundroom");
    await userEvent.click(canvas.getByRole("button", { name: "Save" }));
    await expect(await canvas.findByText("Enter a full name like listen.soundroom.")).toBeVisible();
    await userEvent.clear(field);
    await userEvent.type(field, "listen.soundroom");
    await expect(canvas.queryByText(/TLSA/)).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: "Save" }));
    await userEvent.click(await canvas.findByRole("button", { name: "Continue" }));
    await expect(await canvas.findByText("Added")).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "Finish listen.soundroom" })).toBeNull();

    await userEvent.click(canvas.getByRole("button", { name: "Go online" }));
    await userEvent.click(await canvas.findByRole("button", { name: "Finish listen.soundroom" }));
    const write = navigator.clipboard.writeText;
    navigator.clipboard.writeText = async () => {};
    try {
      await userEvent.click(await canvas.findByRole("button", { name: "Copy A record" }));
      await expect(await canvas.findByRole("button", { name: "A record copied" })).toHaveTextContent("Copied");
    } finally {
      navigator.clipboard.writeText = write;
    }
    await userEvent.click(canvas.getByRole("button", { name: "Check records" }));
    await expect(await canvas.findByRole("heading", { name: "Records not found yet" })).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Check again" }));
    await expect(await canvas.findByText("Connected")).toBeVisible();
  },
};

export const PublishFromOnlineStatus: Story = {
  render: () => <Journey />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Add an ENS name" }));
    await userEvent.type(await canvas.findByRole("textbox", { name: "ENS name" }), "Soundroom.eth");
    await expect(canvas.queryByText(/ipns:/)).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: "Save" }));
    await expect(await canvas.findByText("soundroom.eth")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Continue" }));
    await expect(await canvas.findByText("Your community isn’t online yet.")).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "Publish" })).toBeNull();

    await userEvent.click(canvas.getByRole("button", { name: "Go online" }));
    const publish = await canvas.findByRole("button", { name: "Publish" });
    await expect(canvas.getByLabelText("Times published")).toHaveTextContent("0");
    await userEvent.click(publish);
    await expect(await canvas.findByText("Published")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Finish soundroom.eth" }));
    await userEvent.click(await canvas.findByRole("button", { name: "Check content record" }));
    await expect(await canvas.findByRole("alert")).toHaveTextContent("Not found yet");
    await userEvent.click(canvas.getByRole("button", { name: "Check again" }));
    await expect(await canvas.findByText("Connected")).toBeVisible();
    await expect(canvas.getByLabelText("Times published")).toHaveTextContent("1");
  },
};
