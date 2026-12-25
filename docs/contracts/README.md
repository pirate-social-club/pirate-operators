# Contracts

This page says which of the Solidity contracts in [`contracts/`](../../contracts) an installed community uses, and which ones it does not. They run on MegaETH testnet, chain `6343`, and on a local chain, `31337`.

## What an installed community uses

Four contracts are shared by all communities. They are on the chain already, so nobody sends them for a new community. The first three are in the [record of shared contracts](../self-hosting/shared-contracts.md). The address of `PayOnce` and the digest of its code are in `packages/rewards/pay-once.ts`.

| Shared contract | What it does |
| --- | --- |
| `CommunityDirectoryV3` | Holds the identity of every community, who controls it, who publishes for it, and its configuration. See [Community directory](community-directory.md) |
| `CommunityPostsV1` | Records each revision of a song or video: its author, its kind, and where its manifest is. See [Community posts](community-posts.md) |
| `DanceCapturePolicyV2` | Checks a Dance recording and its decision for `DanceVerdictsV2`. It stores nothing |
| `PayOnce` | Pays a Rewards prize from the caller's own tokens. Each payment ID works once. Only sites with Rewards use it |

A site with Study, Karaoke or Dance also has two contracts of its own. The operator [sends them](../self-hosting/launch-contracts.md) before the setup. A site with songs only has neither.

| Contract of one community | What it does |
| --- | --- |
| `LearningResultsV5` | Shows that the owner has approved the activities: `isAdmitted()` is true once the community's configuration names this contract. No result is published to it. Results of Study and Karaoke are signed on the server and stay in the site's database |
| `DanceVerdictsV2` | Records each submitted dance and the owner's decision about it. The site's publisher sends both |

Some features also use contracts from elsewhere. Rewards uses the drand Quicknet verifier on MegaETH. Paid Live uses the postage and xBZZ contracts on Gnosis. The optional `.pirate` names use `SharedNameRegistryV4` from the `pirate-registry` repository. The programs that pay fees ask the chain's fee oracle for the price.

## What no installation uses

| Contract | Why it is still here |
| --- | --- |
| `OperatorPayments` | Payment for Karaoke line by line. Only local runs and tests use it, and a setup writes the zero address in its place. See [Karaoke results and operator payments](../operator-payments.md) |
| `LearningRecords`, `LearningResultsV2`, `LearningResultsV3`, `LearningResultsV4` | Earlier contracts for learning results. The services still contain readers and publishers for them, but no setup selects one |
| `CommunityDirectoryV1`, `CommunityDirectoryV2`, `NamespaceVerifierAuthorityV1`, `CommunityListingAuthorityV1`, `testnet/DisabledDiscoveryAuthority` | Earlier directories and their role accounts. Only Solidity tests deploy them |
| `DanceVerdictsV1`, `DanceCapturePolicyV1`, `DanceVerdictAuthority`, `DanceVerdictWire` | The first Dance pair. The services still contain code for it, but no setup turns it on |
| `RewardPool`, `interfaces/IMegapot` | A prize drawing on the chain. Only the local acceptance run and tests use it |
| `testnet/StagingControllerAccount`, `testnet/StagingControllerRehearsal` | Accounts for the rehearsal tools `harness/staging-controller*.ts` |
| `test/*` | Stand-ins for the local acceptance run and tests |

`ICommunityDirectoryV1` is not one of them. The posts, learning and Dance contracts read the directory through it.

## Changing a contract

A contract on the chain cannot be changed. A change to its source makes a different contract with a different address, and existing communities do not move to it.

The programs compare the code on the chain with the code that this repository compiles to. For the contracts of an installed community that code includes a digest of the sources, so even a changed comment makes a different contract. Leave these files as they are: `CommunityDirectoryV3.sol`, `CommunityPostsV1.sol`, `PublicationReference.sol`, `LearningResultsV5.sol`, the four files in `dance/` whose names end in `V2`, and the interfaces `ICommunityDirectoryV1.sol`, `ICommunityDirectoryV3.sol` and `ICommunityPostsV1.sol`. `PayOnce` is compiled without that digest, so only its code counts.

After an intended change, run `forge build --offline --ast`, then `node harness/megaeth/generate-directory-v3.ts` and `node harness/megaeth/generate-publication-consent.ts`. They write the interface and the digest that the programs compare with.
