import type { Preview } from "storybook-solidjs-vite";
import "../src/setup/setup.css";

const preview: Preview = {
  parameters: {
    layout: "fullscreen",
    viewport: { defaultViewport: "desktop" },
    a11y: { test: "error" },
  },
};

export default preview;
