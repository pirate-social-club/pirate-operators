import type { Meta, StoryObj } from "storybook-solidjs-vite";
import type { HostNamesView } from "../../../../packages/community-setup/host-names.ts";
import { ChooseNamesPage, SavedNamesPage } from "../host-names.tsx";

// Tagged "part": with both names the page is longer than one view.
const meta = { title: "Wizard/Parts/Names in host setup", tags: ["part"] } satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const view: HostNamesView = {
  schema: "pirate.web2-host-names-view/1",
  state: "choose",
  hostname: "songs.example.com",
  offer: ["hns", "ens"],
  hns: null,
  ens: null,
  records: [],
  portsClosed: false,
};
const both: HostNamesView = {
  ...view,
  state: "saved",
  hns: "club.example-name",
  ens: "example.eth",
  records: [
    { type: "A", at: "club.example-name", value: "203.0.113.10" },
    { type: "TLSA", at: "_443._tcp.club.example-name", value: "3 1 1 " + "4".repeat(64) },
  ],
};

export const Choose: Story = { name: "choose", render: () => <ChooseNamesPage ens="" hns="" view={view} /> };
export const Upgrade: Story = { name: "upgrade", render: () => <ChooseNamesPage ens="" hns="" view={{ ...view, upgrade: true }} /> };
export const KeyInUse: Story = {
  name: "ens-key-in-use",
  render: () => (
    <ChooseNamesPage
      ens="example.eth"
      failure={{ kind: "ens", text: "This name already uses an IPNS key. Ask the administrator of this server to keep it." }}
      hns=""
      view={view}
    />
  ),
};
export const Saved: Story = { name: "saved", render: () => <SavedNamesPage view={{ ...both, portsClosed: true }} /> };
export const SavedInUpgrade: Story = {
  name: "saved-in-upgrade",
  render: () => <SavedNamesPage view={{ ...both, portsClosed: true, upgrade: true }} />,
};
export const Finished: Story = { name: "finished", render: () => <SavedNamesPage view={{ ...both, state: "done" }} /> };
