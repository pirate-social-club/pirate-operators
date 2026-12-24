import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { onCleanup } from "solid-js";
import { expect, fn, within } from "storybook/test";
import type { LocaleCode } from "../../locale.ts";
import { walletStatusMessage } from "../wallet-status-locale.ts";
import {
  VeryClaimPresentation,
  VeryClaimPrompt,
  type ScanProblem,
} from "./very-claim-presentation.tsx";

type Step =
  | "start"
  | "loading"
  | "code"
  | "apple"
  | "google"
  | "waiting"
  | "failed"
  | "notOpened"
  | ScanProblem;

const phone = { viewport: { value: "mobile1", isRotated: false } };

/** The sheet asks which device this is, so the story answers for it. */
function HumanCheckFixture(props: {
  device: "computer" | "phone" | "android";
  step: Step;
  locale?: LocaleCode;
}) {
  Object.defineProperty(navigator, "userAgent", {
    configurable: true,
    value: { phone: "Story iPhone", android: "Story Android", computer: "Story computer" }[props.device],
  });
  onCleanup(() => Reflect.deleteProperty(navigator, "userAgent"));
  const problem = (["unchecked", "timedOut", "linked", "noCode", "tooSoon"] as const).find(
    (one) => one === props.step,
  );
  return problem || props.step === "start" || props.step === "loading" ? (
    <VeryClaimPrompt
      problem={problem}
      notice={problem === "tooSoon" ? walletStatusMessage(props.locale ?? "en", "nextScan", {
        time: props.locale === "ar" ? "٢٠ ثانية" : "20 seconds",
      }) : undefined}
      locale={props.locale}
      busy={props.step === "loading"}
      onScanPalm={fn()}
      onCancel={fn()}
    />
  ) : (
    <VeryClaimPresentation
      intent={{
        intent_id: "intent-story-check",
        state: "pending",
        expires_at: Date.now() + 300_000,
        launch_url: "https://verify.example/palm",
      }}
      qr="/storybook/sample-scan.svg"
      locale={props.locale}
      busy={false}
      retrying={props.step === "failed"}
      verifierOpened={props.step === "waiting"}
      notOpened={props.step === "notOpened"}
      gettingApp={props.step === "apple" || props.step === "google" ? props.step : null}
      onGetApp={fn()}
      onBack={fn()}
      onOpenVerifier={fn()}
      onCheck={fn()}
      onCancel={fn()}
    />
  );
}

const meta = {
  title: "Wallet/Parts/Human check",
  tags: ["part"],
  component: HumanCheckFixture,
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "The real sheets of the palm check before a claim, one state each. No check runs, no app opens, and the code is a sample.",
      },
    },
  },
} satisfies Meta<typeof HumanCheckFixture>;

export default meta;
type Story = StoryObj<typeof meta>;

const says =
  (heading: string, button: string): NonNullable<Story["play"]> =>
  async ({ canvasElement }) => {
    const dialog = within(
      await within(canvasElement.ownerDocument.body).findByRole("dialog", { name: heading }),
    );
    await expect(
      dialog.queryByRole("link", { name: button }) ??
        dialog.getAllByRole("button", { name: button })[0],
    ).toBeVisible();
  };
const onPhone = (step: Step, heading: string, button: string, locale?: LocaleCode): Story => ({
  args: { device: "phone", step, locale },
  globals: phone,
  play: says(heading, button),
});
const onComputer = (step: Step, heading: string, button: string, locale?: LocaleCode): Story => ({
  args: { device: "computer", step, locale },
  play: says(heading, button),
});

export const StartPhone = onPhone("start", "Scan your palm", "Download app");
export const WaitingPhone = onPhone("waiting", "Waiting for Very.org", "Cancel");
export const FailedPhone = onPhone("failed", "Couldn’t check", "Try again");
export const NotOpenedPhone = onPhone("notOpened", "The app didn’t open", "Download app");
export const StartAndroid: Story = {
  args: { device: "android", step: "start" },
  globals: phone,
  play: says("Scan your palm", "Download app"),
};
export const TimedOutPhone = onPhone("timedOut", "Scan timed out", "Try again");
export const PalmUsedPhone = onPhone("linked", "Palm already used", "Scan again");
export const TooSoonPhone = onPhone("tooSoon", "Prove you’re human", "Cancel");
export const CodeComputer = onComputer("code", "Scan your palm", "Download app for iPhone");
export const AppleCodeComputer = onComputer("apple", "Download app", "Back");
export const GoogleCodeComputer = onComputer("google", "Download app", "Back");
export const LoadingComputer = onComputer("loading", "Scan your palm", "Download app for iPhone");
export const ExpiredComputer = onComputer("timedOut", "Code expired", "New code");
export const NoCodeComputer = onComputer("noCode", "Couldn’t load the code", "New code");
export const FailedComputer = onComputer("failed", "Couldn’t check", "Try again");
export const PalmUsedComputer = onComputer("linked", "Palm already used", "Scan again");
export const WaitingPhoneArabic = onPhone("waiting", "في انتظار Very.org", "إلغاء", "ar");
export const FailedPhoneArabic = onPhone("failed", "تعذّر التحقّق", "حاول مرة أخرى", "ar");
export const NotOpenedPhoneArabic = onPhone("notOpened", "لم يُفتح التطبيق", "افتح مرة أخرى", "ar");
export const StartPhoneArabic = onPhone("start", "امسح راحة يدك", "تنزيل التطبيق", "ar");
export const TimedOutPhoneArabic = onPhone("timedOut", "انتهى وقت المسح", "حاول مرة أخرى", "ar");
export const PalmUsedPhoneArabic = onPhone("linked", "راحة اليد مستخدمة من قبل", "امسح مرة أخرى", "ar");
export const TooSoonPhoneArabic = onPhone("tooSoon", "أثبت أنك إنسان", "إلغاء", "ar");
export const CodeComputerArabic = onComputer("code", "امسح راحة يدك", "تنزيل التطبيق لأجهزة iPhone", "ar");
export const AppleCodeComputerArabic = onComputer("apple", "تنزيل التطبيق", "رجوع", "ar");
export const ExpiredComputerArabic = onComputer("timedOut", "انتهت صلاحية الرمز", "رمز جديد", "ar");
