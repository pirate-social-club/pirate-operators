// Opt in only on a disposable lab with the locked Wizard package, Anvil,
// Chromium and FFmpeg. Never start a signing session on a public network.
process.env.PIRATE_TEST_PAIRED_BROWSER = "1";
await import("../linux-web2-community-activation-e2e.test.ts");
