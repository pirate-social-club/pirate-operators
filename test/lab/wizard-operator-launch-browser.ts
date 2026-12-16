// Opt-in entry for the launch suite with its headless loopback Chromium tests.
//
//   node --test test/lab/wizard-operator-launch-browser.ts
//
// It is outside the folders and the .test.ts name that the default run and its
// shards select. It sets only the headless switch. Both headed tests stay
// skipped, also when the caller's environment would turn them on.
export {};

delete process.env.WIZARD_OPERATOR_PAIR_HEADED;
process.env.WIZARD_OPERATOR_LAUNCH_BROWSER = "1";
// The suite reads these while it loads, so it is imported only now.
await import("../wizard-operator-launch.test.ts");
await import("../wizard-operator-pair-load.test.ts");
await import("../wizard-operator-pair-unconfirmed.test.ts");
