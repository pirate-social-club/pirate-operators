# Shared contracts on chain 6343

A new community uses contracts that already exist on MegaETH testnet: the Directory, the Posts contract, the Dance capture policy and the chain's fee oracle. [`shared-contracts-6343.v1.json`](shared-contracts-6343.v1.json) is version 1 of the verified record of them.

Version 1 was verified live on chain 6343 at safe block `38184649` (`0x154f248b8cca141adbdc38cb5ee8cfa512be3b7f10a23175cfcb085b888ca008`) on `2026-12-21T23:26:13Z` using two reads (`https://carrot.megaeth.com` from the operator workstation and `https://timothy.megaeth.com` from the independent outside viewer host `149.5.178.157`), and every address, code hash and template hash matched Install B's real contract inputs. Its `status` is `verified-live-6343`.

Each entry records its `value`, the `source` (either a repository file or a live chain read), and the `liveCheck` performed.

| Field | Value | Verified live at safe block `38184649` |
| --- | --- | --- |
| `genesisHash` | `0x37521b7ab268caffc10a6e23bee0ace6e53f8227b7595fff117b00ac837f29a8` | Block 0 hash on both readers |
| `directory.address` | `0x86e98ef27c6a19c9572d23e088272ec3692f00fe` | `20171` bytes, `runtimeHash` `0x79e29292...`, deployment block `35319754` |
| `posts.address` | `0x45dba0800412fb78ea5cedf7147e924f14d3c890` | `4531` bytes, `runtimeHash` `0x4c1c0c26...`, deployment block `35320117` |
| `capturePolicy.address` | `0xfd2ca8319cbed9df74eb2a36b8cdadd391e64054` | `6676` bytes, `runtimeHash` `0x00bf638e...`, `VERSION() == 2`, deployment block `37060213` |
| `feeOracle.address` | `0x420000000000000000000000000000000000000f` | Proxy `2059` bytes (`0xfa8c9db6...`), EIP-1967 implementation `0xc0d3c0d3c0d3c0d3c0d3c0d3c0d3c0d3c0d3000f` (`7228` bytes, `0x4d195a9d...`) |
| `runtimeTemplates.learning`, `runtimeTemplates.dance` | Build hashes | Checked against repository build artifacts and Install B |

The names match the [launch contract inputs](launch-contracts.md#inputs-fixed-for-both-steps), which take plain values rather than the annotated wrapper objects. `deploymentBlock`, `abiSha256` and `sourceCommit` belong to the Directory profile and contract deployment records. The registrar revision is omitted because every registration update advances it; [the bootstrap page](enrollment-bootstrap.md#reviewed-registrar-revision-and-publisher-gas) explains how to review it.

## Change the record

Never edit a published verified version in place if chain contracts change. Add `shared-contracts-6343.v2.json` with `version` 2, record the new verification block number, block hash and independent readers, and link it here. `test/shared-contracts-record.test.ts` checks version 1 against repository build hashes and verifies that no required field is null or missing verification metadata.
