// Independent local registry evidence for the named-only Wizard path.
process.env.PIRATE_TEST_PAIRED_NAME = "hns";
await import("./paired-wizard.ts");
