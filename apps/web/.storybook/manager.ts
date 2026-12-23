import { addons } from "storybook/manager-api";
import { toId } from "storybook/internal/csf";
import links from "../scripts/storybook/paper-links.json";

// Qualify the linked family once. Individual story IDs and bookmarks stay stable.
const labels = new Map<string, string>([["patterns-engagement-verticalfeed", "kit"]]);
for (const [, title, usage] of Object.values(links)) {
  if (usage === "kit-only") labels.set(toId(title), "kit");
  if (usage === "planned") labels.set(toId(title), "kit, planned");
  if (usage === "inactive") labels.set(toId(title), "kit, inactive tab");
}

addons.setConfig({
  sidebar: {
    renderLabel(item) {
      if (item.id === "patterns-navigation-mobilefooternav") return "MobileFooterNav (kit, 4 tabs)";
      if (item.id === "shell-parts-navigation") return "Navigation (app, 5 tabs)";
      const label = labels.get(item.id);
      return label ? item.name + " (" + label + ")" : item.name;
    },
  },
});
