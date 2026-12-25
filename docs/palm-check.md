# Palm check for prizes

Before a member can take a prize, they scan their palm with the Very app. The site stores that this palm belongs to this account, and one palm counts for one account only. The check is needed once: later prizes of the same account use the stored link.

This page describes the request, the proof and the limits of this check. The code is in `packages/rewards/`: `very-transport.ts` speaks to Very, `very-proof.ts` checks the proof, and `claims.ts` starts the scans and stores the link. The format follows the package `@veryai/widget`, version 1.0.22, which is not installed here.

## The request

1. The site makes a random challenge of 128 bits and a random AES key, and stores the scan with the account and the wallet.
2. It sends the request to `https://bridge.very.org/api/v1/sessions`, encrypted with AES-256-GCM and a 12-byte IV.
3. The browser shows the link `veros://verify`, with the session and the key, as a QR code. Whoever sees the code can read the answer, so it must stay private.
4. The site asks the bridge for the answer, at most every two seconds, and decrypts it. `initialized`, `pending`, `received` and `processing` mean that it must wait.
5. The site checks that the proof belongs to its request. Then it sends the proof to `https://verify.very.org/api/v1/verify` and accepts only the status `valid`.

The request names the app ID from the Rewards profile, credential type `3` and the context `VeryAI - Palm Verification Timestamp`. An answer may have at most 1 MiB and must come within 15 seconds. Redirects are refused. Messages about failures never contain the answer of Very, a session or a proof.

## The scope

Very gives a palm a different number in each scope. The scope belongs to one Rewards program, so the numbers of two programs cannot be compared. `rewardProgramScope` in `packages/rewards/validation.ts` calculates it:

```text
scope             = keccak256(abi.encode("pirate-manual-rewards-scope/2", bytes32 programId, uint256 6343))
externalNullifier = the low 160 bits of keccak256(abi.encode("pirate-very-external-nullifier/2", scope)), in decimal
stored subject    = keccak256(abi.encode("pirate-manual-rewards-subject/2", scope, uint256 subject))
```

The wallet, the prize and the challenge are not part of it, so a new scan of the same palm gives the same subject. A change to these formulas would let every palm count again.

## The proof

The proof is a Groth16 proof on the curve `bn128` with ten public signals. The site compares them with its request:

| Signal | Expected |
| --- | --- |
| 0 | The credential type, `3` |
| 1 | The number of the context, `CONTEXT_ID` in `very-proof.ts` |
| 2 | The subject: the number of this palm in this scope. Never zero |
| 3 | The SHA-256 of `externalNullifier` as decimal text, modulo the scalar field |
| 4 | The challenge |
| 5 | The end of the scan in seconds, rounded up. The credential must be valid until then |
| 7 | `0` or `1` |
| 8, 9 | The range of the timestamp, `1743436800` to `2043436800` |

Signal 6 is not used.

## Starting a scan

The site has 30 seconds to open a scan at Very, and the member has 5 minutes to finish it. The first two scans in ten minutes start at once. After that the account waits 10, 20, 40 and then 60 seconds after each scan, unless one of its prizes ends in the next ten minutes.

If Very cannot be reached, the scan stays open. If the scan failed, or its proof does not fit, it is closed and the member can start another. If the palm belongs to another account, or the account is linked to another palm or wallet, the scan ends as `subject_conflict`. The prize can then still be claimed with another scan until it expires.

The key and the link are deleted when a scan ends. The site stores the hash of the subject, never the subject, the proof or a picture.

## What the check does not show

- That a person has only one palm in the system. It is not known what happens with the other hand, with a second phone, or after the app was installed again.
- That the scan is recent. The range of the timestamp covers years, and it is not known which event the timestamp describes.
- That the member is the person who scanned. Somebody can scan their palm for the wallet of another person.
- Anything without trust in Very. Only its verifier checks the proof itself and the keys of the issuer. No contract checks it.
