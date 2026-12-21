import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { AppHeader, IconButton, IconList, MobilePageHeader, Type } from "../design-system.ts";
import { AppSidebar } from "./reference/app-sidebar.tsx";
import { MobileFooterNav, type FooterNavItemId } from "./reference/mobile-footer-nav.tsx";
import { NavigationDrawer } from "./reference/navigation-drawer.tsx";
import { primaryNavigation, type ApplicationNavigationScope } from "./reference/navigation-model.ts";

const meta = {
  title: "Shell/Parts/Navigation",
  tags: ["part"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const community = {
  communityId: "harbor",
  displayName: "Harbor Collective",
  href: "/#/community",
};
const scope: ApplicationNavigationScope = { kind: "community", community };
const destinations = {
  home: "/#/",
  songs: "/#/songs",
  wallet: "/wallet",
  notifications: "/#/notifications",
  profile: "/#/account",
};
const items = primaryNavigation.map(({ id, label }) => ({
  id, label, iconKind: id, href: destinations[id],
}));

export const Sidebar: Story = {
  render: () => {
    const [path, navigate] = createSignal(community.href);
    return (
      <AppSidebar
        class="h-dvh"
        primaryItems={items}
        activeItemId={items.find((item) => item.href === path())?.id}
        onNavigate={(id) => {
          const item = items.find((item) => item.id === id);
          if (item) navigate(item.href);
        }}
        navigationScope={scope}
        communityState={{ kind: "hidden" }}
        communities={[community]}
        currentPath={path()}
        onNavigateCommunity={navigate}
      />
    );
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const current = canvas.getByRole("link", { name: /Harbor Collective/ });
    await expect(current).toHaveAttribute("aria-current", "page");
    const wallet = canvas.getByRole("link", { name: "Wallet" });
    await userEvent.click(wallet);
    await expect(wallet).toHaveAttribute("aria-current", "page");
    await expect(current).not.toHaveAttribute("aria-current");
    await userEvent.click(current);
    await expect(current).toHaveAttribute("aria-current", "page");
    await expect(wallet).not.toHaveAttribute("aria-current");
  },
};

function Footer(props: { initial: FooterNavItemId }) {
  const [active, select] = createSignal(props.initial);
  const [unread, setUnread] = createSignal(true);
  return (
    <MobileFooterNav
      forceMobile
      signedIn
      accountHandle="harbor"
      activeItem={active()}
      notificationsUnread={unread()}
      onHomeClick={() => select("home")}
      onSongsClick={() => select("songs")}
      onWalletClick={() => select("wallet")}
      onNotificationsClick={() => {
        setUnread(false);
        select("notifications");
      }}
      onProfileClick={() => select("profile")}
    />
  );
}

export const CommunityFooter: Story = {
  render: () => <Footer initial="none" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const tabs = canvas.getAllByRole("button");
    await expect(tabs.map((tab) => tab.getAttribute("aria-label"))).toEqual(
      primaryNavigation.map((item) => item.label),
    );
    await expect(canvas.queryByRole("button", { current: "page" })).toBeNull();
  },
};

export const Notifications: Story = {
  render: () => <Footer initial="home" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Notifications" }));
    await expect(canvas.getByRole("button", { current: "page" })).toHaveAccessibleName("Notifications");
  },
};

export const CommunityDrawer: Story = {
  render: () => {
    const [path, navigate] = createSignal("");
    return (
      <div class="max-w-xs bg-sidebar p-4 text-sidebar-foreground">
        <NavigationDrawer
          state={{ kind: "hidden" }}
          scope={scope}
          communities={[community]}
          currentPath={path()}
          onRetry={fn()}
          onNavigate={navigate}
        />
      </div>
    );
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const link = await canvas.findByRole("link", { name: /Harbor Collective/ });
    await userEvent.click(link);
    await expect(link).toHaveAttribute("aria-current", "page");
    await expect(link).toHaveAttribute("href", community.href);
  },
};

export const CompactHeader: StoryObj<typeof MobilePageHeader> = {
  args: {
    density: "compact",
    title: community.displayName,
    titleAvatarFallback: community.displayName,
    titleAvatarSeed: community.displayName,
    onBackClick: fn(),
    onTitleClick: fn(),
  },
  render: (args) => <MobilePageHeader {...args} />,
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement);
    const back = canvas.getByRole("button", { name: "Back" });
    const title = canvas.getByRole("button", { name: "Open " + community.displayName });
    await expect(title).toHaveTextContent(community.displayName);
    await userEvent.click(title);
    await expect(args.onTitleClick).toHaveBeenCalledOnce();
    await expect(args.onBackClick).not.toHaveBeenCalled();
    await userEvent.click(back);
    await expect(args.onBackClick).toHaveBeenCalledOnce();
  },
};

export const PhoneHeader: Story = {
  render: () => (
    <AppHeader
      class="border-b-0 bg-background backdrop-blur-none"
      forceMobile
      hideBrand
      showCreateAction={false}
      showNotificationsAction={false}
      showProfileAction={false}
      showWalletAction={false}
      showConnectAction={false}
      mobileLeadingContent={
        <IconButton aria-label="Open navigation" class="-ms-1.5" onClick={fn()} variant="ghost">
          <IconList class="size-6" />
        </IconButton>
      }
      mobileCenterContent={<Type as="span" variant="h4">Wallet</Type>}
    />
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText("Wallet")).toBeVisible();
    await expect(canvas.getByRole("button")).toHaveAccessibleName("Open navigation");
    const header = canvasElement.querySelector("header");
    await expect(header).not.toBeNull();
    await expect(getComputedStyle(header!).borderBottomWidth).toBe("0px");
  },
};
