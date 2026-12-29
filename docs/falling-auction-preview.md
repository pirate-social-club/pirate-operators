# Local falling-price auction preview

Isolated local preview of the falling-price `$USDm` auction screens (`NamesForSale`, `NameAuction`, `BuyingSheet`, `AuctionList`, `NewAuction`, `HandlesList`) against a disposable Anvil V5 chain, `SharedNameFallingAuctionV5`, `fallingAuctionApi`, and the holdings indexer. Local Anvil accounts sign in the harness only (`POST /api/preview/sign`); MOSS wallet is never loaded.

Build into `apps/web/dist/auction-preview`:

```sh
cd apps/web && node_modules/.bin/vite build --config vite.auction-preview.config.ts
```

Start on `http://127.0.0.1:4182` (ports `4177` through `4181` are rejected):

```sh
node harness/hns-falling-auction-preview-server.ts
```

Seeded state: `.harbor` and `.lights`, three open auctions (`cove.harbor` affordable, `star.lights` above balance, `tide.harbor` ending within 12 hours), and one ended unsold auction (`dawn.lights`). Verify with `node --test test/pirate-hns-falling-auction-preview.test.ts`.
