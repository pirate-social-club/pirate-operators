import { addons } from "storybook/manager-api";
import { toId } from "storybook/internal/csf";
import links from "../scripts/storybook/paper-links.json";

// Only change sidebar text. Paper references and bookmarks use the original titles and IDs.
const verify = toId("Shell/Parts/VerifySheet (planned)");
const notifications = toId("Shell/Screens/Notifications (planned)");
const labels = new Map<string, string>([
  [toId("Patterns/Engagement/VerticalFeed"), "kit only"],
  [toId("Patterns/Navigation/MobileFooterNav"), "kit, 4 tabs"],
  [toId(links.MobileFooterNav[1]), "app, 5 tabs"],
  [verify, "palm in app"],
  [notifications, "app + examples"],
  [toId("Community/Flows/Management"), "planned shell"],
  [toId("Community/Flows/Check trivia"), "planned"],
  [toId("Community/Flows/Independent connections"), "planned"],
  [toId("Dance/Flows/Review queue"), "in app"],
  [toId("Wallet/Screens/Reward operator"), "in app"],
]);
for (const [, title, usage] of Object.values(links)) {
  if (!title.startsWith("Patterns/") && !title.startsWith("Components/")) continue;
  const label = usage === "kit-only" ? "kit only"
    : usage === "inactive" ? "inactive tab"
    : usage === "planned" ? "planned" : "in app";
  labels.set(toId(title), label);
}

// The index has export names before a story loads its args. Arabic shows the choice screen.
const plannedChecks = new Set([
  "StartComputer", "StartIPhone", "Arabic",
  "PassportComputer", "PassportIPhone", "PassportAndroid", "WaitingForZkPassport", "IdLinked",
]);
const exampleChecks = new Set(["CouldNotCheck", "Expired", "ExpiredComputer", "PalmLinked"]);
const exampleRows = new Set(["NewMember", "WithResults", "FromTheIcon", "Computer"]);

addons.setConfig({
  sidebar: {
    renderLabel(item) {
      if (item.type === "story") {
        if (item.parent === verify && plannedChecks.has(item.exportName)) return item.name + " (planned)";
        if (item.parent === verify && exampleChecks.has(item.exportName)) return item.name + " (example)";
        if (item.parent === notifications && exampleRows.has(item.exportName)) return item.name + " (planned rows)";
      }
      const label = labels.get(item.id);
      return label ? item.name.replace(/ \(planned\)$/, "") + " (" + label + ")" : item.name;
    },
  },
});
