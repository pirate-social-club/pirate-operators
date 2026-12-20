import { addons } from "storybook/manager-api";

// Keep kit examples available to the interaction suite and distinguish them
// from the controls on the app screens. IDs and deep links stay stable.
const kitExamples = new Set([
  "components-actions-pillbutton",
  "components-forms-prefixinput",
  "components-forms-select",
  "components-overlays-alertdialog",
  "patterns-forms-copyfield",
  "patterns-forms-optioncard",
  "patterns-engagement-commentpill",
  "patterns-engagement-rewardpill",
  "patterns-engagement-votepill",
  "patterns-engagement-verticalfeed",
]);

addons.setConfig({
  sidebar: {
    renderLabel(item) {
      if (item.id === "patterns-navigation-mobilefooternav") return "MobileFooterNav (kit, 4 tabs)";
      if (item.id === "shell-parts-navigation") return "Navigation (app, 5 tabs)";
      return kitExamples.has(item.id) ? item.name + " (kit)" : item.name;
    },
  },
});
