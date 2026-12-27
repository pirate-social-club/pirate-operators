# Proposed registrar package digests

The [hosted draft check](https://github.com/pirate-social-club/pirate-operators/actions/runs/52059848240)
at `65ce804370b18a907744d8bd3248dead2eae833f` measured the following SHA-256
values. Both enrollment profiles produced the same Worker and source map
of file digests. The site type check failed on that revision and the branch
subsequently incorporated its repair.

| Artifact | SHA-256 |
| --- | --- |
| Registrar Worker | `0x7ddbe8e0139a5f0f6d901c5cd9472e1b1551e47f3a84329ca478b1f0d09ff72a` |
| Canonical sourceHashes object | `0x6193333bc444d39413e1872ab5e29090e02604346a42ba2d522464a280494f6f` |
| Ordinary fixture profile | `0x7bc0734855343d588b0640b11ff68a30cfcf3c620c8775dec5a510816249d4a7` |
| Primary fixture profile | `0x0bea75e041e80228e26dc14566960d69e13acf957f9b57b6f8f6d7fd111f9d97` |

The profiles include disposable identities and runtime inputs. Their digests
change on each run. Use the Worker and source measurements to compare the
two fixture builds. Generate and review a fresh package digest for the
combined release with its selected configuration. The existing publishing
and recognition checks passed without any change to their reviewed pins.
