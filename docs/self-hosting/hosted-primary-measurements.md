# Proposed registrar package digests

The [hosted draft check](https://github.com/pirate-social-club/pirate-operators/actions/runs/52072400750)
at `159d4ef9d18c01d5376ecb638d03e3d82a74f0c0` measured the following SHA-256
values. Both enrollment profiles produced the same Worker and source map
of file digests. All 34 selected cases, the type checks and the managed
Worker pin check passed. These values remain proposals for review.

| Artifact | SHA-256 |
| --- | --- |
| Registrar Worker | `0xaaccc10264543e59695340a1d31f4f5206c0e8ec83ff82c6f593d0be73fe104e` |
| Canonical sourceHashes object | `0xdf4d62e654331dd2f356385765593a7e4603e8d5d8496cfb138d110444d2d7ba` |
| Ordinary fixture profile | `0x51251fec2d5b5f5e99e856c04fae61a688afb07d5d20f3a57a11b78a2c24fa16` |
| Primary fixture profile | `0x1b50bcb74c858b2be189e6d66d2d5d67aaff5ecc8e46b00e0eae2ac454ab5b96` |

The profiles include disposable identities and runtime inputs. Their digests
change on each run. Use the Worker and source measurements to compare the
two fixture builds. Generate and review a fresh package digest for the
combined release with its selected configuration. The existing publishing
and recognition checks passed without any change to their reviewed pins.
