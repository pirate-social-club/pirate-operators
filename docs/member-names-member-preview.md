# Local member handles preview

This isolated local preview runs the member-facing handle screens (`ChooseHandleOnTld`, `HandlesList`, `NameSite`, and `NameSiteEmpty`) against the real Delivery 1 and Delivery 2 claim server, holdings indexer, disposable SQLite database, and disposable local V5 chain.

## Scope

The preview covers multi-TLD free handle claiming, Handles listing, primary handle switching and clearing, received-name visibility, and the standalone `<handle>.<tld>` profile site.

Paid short-name checkout and paid renewals display a plain-words note until direct USDm payment routes are connected.

## Build and run

Build the isolated preview bundle into `apps/web/dist/member-preview`:

```sh
cd apps/web && node_modules/.bin/vite build --config vite.member-preview.config.ts
```

Start the preview server on `http://127.0.0.1:4179` (auto-builds the bundle if it is missing):

```sh
node harness/hns-member-names-member-preview-server.ts
```

Use `--port=<number>` to bind a different loopback port. Ports `4177` and `4178` are reserved for other local previews and are rejected.

Stop the server with `Ctrl+C` (`SIGINT`) or `SIGTERM`. The server closes its HTTP listeners, shuts down the local claim server and local chain, and removes its temporary SQLite directory before exiting with code `0`.

## Seeded local state

Two active TLDs are opened on the disposable local chain:

- `.harbor`: free 8+ character handles with `$0` annual renewal, priced 1 to 7 character tiers, reserved labels (`club`, `admin`, `support`, `harbormaster`), and `nightowl.harbor` already claimed.
- `.lights`: free 8+ character handles with `$1` annual renewal, priced 1 to 7 character tiers, and reserved labels (`club`, `admin`, `support`).

Two switchable local members are available in the top bar:

- New member: starts with zero handles and can claim a free 8+ character handle on `.harbor` and `.lights`.
- Existing member: starts with `nightowl.harbor` as their primary handle and a gifted `harborbell.harbor` shown under Received, can claim a second free handle on `.lights`, switch their primary handle, or clear their primary handle to see the empty Name site state.

## Verification

Run the integration test suite:

```sh
node --test test/pirate-hns-member-names-member-preview.test.ts
```
