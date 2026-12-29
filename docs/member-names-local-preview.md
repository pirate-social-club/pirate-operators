# Member Names Local Clickable Preview

This local preview connects the Manage (`ManageNames`) and Setup (`UsernamesSetup`) screens directly to the real C1a (`operatorNamesReadApi`), C1b (`operatorPolicyApi`), and C2 (`operatorWriteApi`) handlers backed by a disposable local Anvil V5 registry and disposable SQLite databases.

No production entrypoints, live servers, real keys, mainnet RPCs, or real Handshake DNS calls are used. Everything runs on `127.0.0.1` with Anvil's local test accounts.

## Launch command

From the repository root, run:

```bash
node harness/hns-member-names-preview-server.ts
```

On first run the launcher builds the isolated SolidJS preview bundle (`apps/web/vite.names-preview.config.ts`) into `apps/web/dist/names-preview/`, starts a disposable Anvil V5 chain on `127.0.0.1`, seeds two sample TLDs, and listens at:

```text
http://127.0.0.1:4177
```

Pass `--port=<number>` to bind a different localhost port.

## Seeded local state

- `.harbor`: active TLD with valid Handshake records (`TXT`, `NS`, `GLUE4`, `GLUE6`, `DS`, 12 confirmations), `claimsEnabled: true`, paid sales enabled, 5% royalty, length prices (`Free` first year / `$1` renewal for 8+ characters up to `$500` / `$1,000` for 1 character), premium names (`dj.harbor`, `radio.harbor`), reserved names (`support.harbor`, `admin.harbor`), protected community entrance (`club.harbor`), and a seeded member handle `nightowl.harbor` for bidirectional username/wallet gift lookup.
- `.lights`: TLD with `claimsEnabled: false`, paid sales off, a wrong `GLUE4` record and extra `NS` record (`needsSwitch: true`), and un-backfilled active count (`countsKnown: false`, displayed as unknown rather than `0`). Use the top bar `.lights` selector to switch `.lights` between `Wrong`, `Missing`, `Couldn’t check`, and `Working`.
- `.dock`: dedicated sample TLD for Setup's `Add TLD` flow, returning its own expected Handshake records. Other new TLD names are refused cleanly in the preview.

## What you can click through

- Switch between `Manage` and `Setup` and between `Desktop` and `Mobile` widths from the top bar.
- Toggle `Members can claim` to update `claimsEnabled` immediately (no transaction); turning it off while paid sales are on also prompts to turn `salesEnabled` off via C2 so both free claims and paid sales stop.
- Edit length prices, royalty, premium names, reserved names, or gift a name, then confirm through the plain confirmation sheet (with step counter `1 of N` for multi-step changes and technical transaction data behind a closed `Details` disclosure).
- Open `.lights` in Setup while its records are wrong, missing, or unreachable to inspect its records directly.

## Open question for real-app wiring

C2 (`operatorWriteApi`) intentionally manages on-chain operator writes (`salesEnabled`, pricing, overrides, gifts) and has no field for `claimsEnabled`, which is a server-side setting in `packages/community-names/tld-store.ts` (`setStoredTldClaimsEnabled`). Before wiring the real app, decide which authenticated operator HTTP route updates `claimsEnabled` and which role may call it.
