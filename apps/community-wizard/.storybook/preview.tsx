import type { Preview } from "storybook-solidjs-vite";
import "../src/setup/setup.css";

const preview: Preview = {
  parameters: {
    options: { storySort: { order: ["Wizard", ["Screens", "Flows", "Parts"]] } },
    layout: "fullscreen",
    viewport: { defaultViewport: "desktop" },
    a11y: { test: "error" },
  },
};

export default preview;
