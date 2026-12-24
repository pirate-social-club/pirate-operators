import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { SpeechPage } from "./speech-pages.tsx";

// Replacing the ElevenLabs key once the community is live.
const meta = {
  title: "Wizard/Screens/Speech",
  tags: ["screen"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;
const back = () => {};
const key = "SPEECHFIXTURE016";

export const ReplaceKey: Story = {
  name: "replace-key",
  render: () => <SpeechPage onBack={back} onCheckSaved={back} replacing value={key} />,
};
export const ReplaceKeyRejected: Story = {
  name: "replace-key-rejected",
  render: () => (
    <SpeechPage
      error={{ declined: { reason: "invalid_key" } }}
      onBack={back}
      onCheckSaved={back}
      replacing
      value=""
    />
  ),
};
export const SavedKeyMissingPermission: Story = {
  name: "saved-key-missing-permission",
  render: () => (
    <SpeechPage
      error={{ declined: { reason: "missing_permission", missing: ["forced_alignment"] }, saved: true }}
      onBack={back}
      onCheckSaved={back}
      replacing
      value=""
    />
  ),
};
export const ReplaceKeyNotConfirmed: Story = {
  name: "replace-key-not-confirmed",
  render: () => <SpeechPage confirming error="unconfirmed" onBack={back} replacing value="" />,
};
export const ReplaceKeyRefused: Story = {
  name: "replace-key-refused",
  render: () => (
    <SpeechPage
      error={{
        message: "The key was changed in another tab. Enter it again.",
        code: "speech_credential_generation_changed",
        settled: true,
      }}
      onBack={back}
      onCheckSaved={back}
      replacing
      value=""
    />
  ),
};
