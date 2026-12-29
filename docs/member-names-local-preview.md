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

- `.harbor`: active TLD with valid Handshake records (`TXT`, `NS`, `GLUE4`, `GLUE6`, `DS`, 12 confirmations), paid sales enabled, 5% royalty, length prices (`Free` first year / `$1` renewal for 8+ characters up to `$500` / `$1,000` for 1 character), premium names (`dj.harbor`, `radio.harbor`), reserved names (`support.harbor`, `admin.harbor`), protected community entrance (`club.harbor`), and a seeded member handle `nightowl.harbor` for bidirectional username/wallet gift lookup.
- `.lights`: TLD with paid sales off, a wrong `GLUE4` record and extra `NS` record (`needsSwitch: true`), and un-backfilled active count (`countsKnown: false`, displayed as unknown rather than `0`). Use the top bar `.lights DNS` selector to switch `.lights` between `Wrong + Switch`, `Missing`, `Unreachable`, and `Valid`.

## What you can click through

- Switch between `Manage (#821)` and `Setup (#880)` and between `Desktop` and `Mobile (390px)` widths from the top preview bar.
- Inspect TLD health, separate claims/sales toggle state, Handshake records (with Copy always copying the expected record), pricing tiers, premium names, and reserved names.
- Click Save, Gift, Add/Remove reserved names, or toggle `Members can claim` to inspect the real C2 unsigned transaction calldata (`from`, `to`, `method`, `data`), sign and execute it on local Anvil, canonically resume through C2, and watch live C1a/C1b state refresh.
- Click `Test club.<tld> guard` to confirm C2 refuses modifying the community entrance with `409 Conflict` (`protected_entrance`).
