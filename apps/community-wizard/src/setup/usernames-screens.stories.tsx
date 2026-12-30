import type { Meta, StoryObj } from "storybook-solidjs-vite";
import {
  AddUsernameTldPage, ConnectUsernameTldPage, SwitchUsernameTldPage, UsernameLengthPage, UsernamePricePage,
  UsernameReservedPage, UsernameTldPage, UsernamesPage,
} from "./usernames-pages.tsx";
import { PRICES, RECORDS } from "./usernames-story-fixtures.ts";

// Paper Names/Setup. For after v1: setup does not have this step yet.
const meta = { title: "Wizard/Screens/Usernames (planned)", tags: ["screen"] } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;
const back = () => {};

export const List: Story = { name: "usernames", render: () => (
    <UsernamesPage onBack={back} tlds={[{ name: "harbor", state: "working" }, { name: "lights", state: "confirming" }]} />
  ) };
export const ListProblems: Story = { name: "usernames-problems", render: () => (
    <UsernamesPage onBack={back} tlds={[{ name: "harbor", state: "working" }, { name: "lights", state: "not-working" }, { name: "dock", state: "unknown" }]} />
  ) };
export const Tld: Story = {
  name: "usernames-tld",
  render: () => <UsernameTldPage claims name="harbor" onBack={back} price="Free–$500" reserved={3} />,
};
export const Price: Story = { name: "usernames-price", render: () => <UsernamePricePage onBack={back} prices={PRICES} /> };
export const Length: Story = { name: "usernames-length", render: () => <UsernameLengthPage length={3} onBack={back} price={PRICES[3]!} /> };
export const LengthLater: Story = { name: "usernames-length-later", render: () => <UsernameLengthPage length={5} onBack={back} price={PRICES[5]!} /> };
export const Reserved: Story = {
  name: "usernames-reserved",
  render: () => <UsernameReservedPage names={["support", "admin"]} onBack={back} own="club" tld="harbor" />,
};
export const AddTld: Story = { name: "usernames-add-tld", render: () => <AddUsernameTldPage onBack={back} value="lights" /> };
export const ConnectTld: Story = {
  name: "usernames-connect-tld",
  render: () => <ConnectUsernameTldPage name="lights" onBack={back} records={RECORDS} />,
};
export const SwitchTld: Story = { name: "usernames-switch-tld", render: () => <SwitchUsernameTldPage name="harbor" onBack={back} own="club" /> };
export const NoTld: Story = { name: "usernames-no-tld", render: () => <UsernamesPage onBack={back} tlds={[]} /> };
