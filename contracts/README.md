# Contract sources

These are the Solidity sources. [Contracts](../docs/contracts/README.md) says which of them an installed community uses, which ones are not in use, and which files must stay as they are.

| Folder | Content |
| --- | --- |
| This folder | Contracts for learning results, operator payments and prizes |
| `community/` | The community directory, the posts contract, the check of IPFS references that both use, and the role accounts of earlier directories |
| `dance/` | Contracts for Dance results and recordings |
| `interfaces/` | Interfaces that other contracts and the programs build against |
| `test/` | A token, accounts and a prize provider for local runs and tests |
| `testnet/` | Accounts for tests and rehearsals on MegaETH testnet |

`forge build` compiles them with the settings in [`foundry.toml`](../foundry.toml). Their tests are in [`test/solidity/`](../test/solidity) and run with `forge test --offline`.
