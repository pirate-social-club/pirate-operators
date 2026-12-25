# Community directory

`CommunityDirectoryV3` records which communities exist. For each one it holds the identity, the accounts that control it and publish for it, the digest of its web address, and the address and digest of its public configuration file. One contract serves all communities.

This page says who may change what, and what the configuration file contains. The source is [`CommunityDirectoryV3.sol`](../../contracts/community/CommunityDirectoryV3.sol), and [`ICommunityDirectoryV3.sol`](../../contracts/interfaces/community/ICommunityDirectoryV3.sol) lists its functions and events. The [record of shared contracts](../self-hosting/shared-contracts.md) has the address in use.

## Identity

A community has a random 32-byte community key. Its ID is:

```text
communityId = keccak256(abi.encode(keccak256("pirate.community/2"), chainId, communityKey))
```

The ID does not depend on the web address, the names, the controller or the publisher, so changing one of them never makes another community. Registration also stores an installation ID, a second random value. The key and the installation ID never change, and the directory accepts each key once. A new key makes a new community, and the posts of the old one do not move to it.

## Accounts

| Account | May do |
| --- | --- |
| Admin | Choose the registrar, the verifiers and the listing authority, end all proofs of one kind, and admit registries for Handshake names. It hands over in two steps, `proposeAdmin` and then `acceptAdmin` from the new account |
| Registrar | Register new communities, until its permission ends or its total is used up. It cannot also be the admin, a verifier or the listing authority |
| Controller | Change the configuration and the web address of its community, and hand the community to another controller |
| Publisher | Nothing in this contract. The [posts contract](community-posts.md) accepts posts from this account only |
| Web2 verifier, namespace verifier | Record or withdraw the proof of a web address, or of a Handshake name |
| Listing authority | List a community, or take it off the list |

The contract looks at `msg.sender` only, so the controller can be an ordinary account or a smart account. Nobody can act in its place. The admin cannot change a configuration or name another controller, and a lost controller key cannot be replaced. That community must then be registered again with a new community key.

## Registration

`registerHostedCommunity(binding, configuration, originSha256, registrarRevision)` creates a community with configuration revision 1. `originSha256` is the SHA-256 of the web address as text, for example of `https://club.example.org`.

The admin gives the registrar its permission with `configureRegistrar(account, validUntil, totalLimit, expectedRevision)`. Each such call raises the revision of the permission, and a registration must name the current one. The total counts every registration ever made and never goes down. The zero address with a zero end time turns registration off.

The hosted registration service sends the registration. Before that it reads the configuration file from IPFS, and `/.well-known/pirate-community.json` from the web address over HTTPS, and compares both with the registration that the controller approved.

## Configuration

The contract stores the controller, the publisher, the addresses `operatorPayments` and `learningRecords`, and the IPFS address and SHA-256 of a file. It cannot read that file. The file is canonical JSON, with sorted keys and no spaces, of at most 64 KiB. `parseWeb2Configuration` in `packages/community/web2-config-manifest.ts` accepts exactly these fields. Addresses and digests are in lower case.

| Field | Content |
| --- | --- |
| `schema` | `pirate.community-config/4` |
| `chainId`, `directory`, `postsContract` | The chain and the two shared contracts |
| `communityKey`, `communityId`, `installationId` | The identity |
| `configurationRevision` | The revision that this file belongs to, starting at 1 |
| `controller`, `publisher` | The two accounts |
| `operatorPayments` | The zero address on an installed community |
| `learningRecords` | The community's `LearningResultsV5`, or the zero address |
| `app` | `label`, the name of the community, and `origin`, its web address |
| `feed` | `endpoint`, which is the web address followed by `/api/feed`, and `signingKeyId` |
| `policies` | `admission`, the version and digest of the publishing policy; `moderationSigner`; and `recognition`, the profile of the service that checks songs |
| `publisherRevocations` | Publishers whose later posts are not trusted, see [below](#revoking-a-publisher) |

An installed community has the policy `pirate-owner-catalog/2026-11-13/1`. Only this policy has a `recognition` profile, and it must have one. The signer in that profile must differ from the controller, the publisher and the moderation signer.

The IPFS reference in the contract is `ipfs://` and a CID, at most 512 bytes long. The contract also accepts older CIDs and paths. The programs accept only a CIDv1 without a path, with a SHA-256 digest.

## Publishing a configuration

A configuration file is on IPFS before the chain names it.

1. The setup builds the complete next file, computes its IPFS address and SHA-256, and pins it with the community's own Filebase account.
2. Only then the transaction is sent. A change names the revision that it replaces. If the community has changed in the meantime, the contract refuses it, and no transaction takes effect twice.
3. Every file stays pinned. A reader goes through all revisions from the first one, and nobody can post while one of them cannot be read. If the community's Filebase bucket is lost, the Wizard stores the files again in the new one.

### What an installed community accepts

Registration makes revision 1, in which `learningRecords` is the zero address. A site with songs only keeps it. On a site with Study, Karaoke or Dance the owner's [fourth approval](../BARE-SERVER-GUIDE.md#approval-4-turn-on-study-karaoke-and-dance) calls `configureHostedCommunity` and makes revision 2, which differs only in naming the community's `LearningResultsV5`.

The contract allows further changes, but an installed community must never make one. The site and the hosted services accept no other configuration: posting stops, the site does not start again, and putting the old values back is one more change. This covers the publisher, the controller and the web address. The guide says what to do [if somebody else may have the publisher's key](../BARE-SERVER-GUIDE.md#if-somebody-else-may-have-the-publishers-key).

### Revoking a publisher

`publisherRevocations` says which posts of an earlier publisher are not trusted. It is a decision of the controller in the configuration file, and the contract does not know it. Every community starts with an empty list. An entry has `postsContract`, `publisher` and `fromBlock`, a decimal block number as text.

- `publisher` published for this community in an earlier revision, and is not the publisher of the new one.
- `postsContract` is the community's own, and `fromBlock` is not later than the block of the new configuration.
- Later files keep every entry unchanged and may add more. Of two entries for one publisher, the earlier block counts.

[Community posts](community-posts.md#posts-of-a-revoked-publisher) says what readers then do. The readers support this today, but an installed community cannot use it, because it accepts no new publisher.

## Handing over control

The contract can give a community to another controller in two transactions. The current controller calls `proposeControllerTransfer` with the complete next configuration and a deadline. The new controller calls `acceptControllerTransfer` from its own account with the number of the proposal and the same configuration, before the deadline has passed. A new proposal, any change of the configuration or `cancelControllerTransfer` ends the proposal. Its number is never used again.

The change also ends the listing and the proofs below. No program here offers it, and an installed community does not accept it.

## Verified and listed

A verifier can record two kinds of proof for a community.

| | Web address | Handshake name |
| --- | --- | --- |
| Call | `verifyWeb2` | `attachHns` |
| Longest validity | 30 days after the observation | 24 hours after the observation |
| Ends early | When it is withdrawn, or the web address or the controller changes | When it is withdrawn, the controller changes, or the registry has other code than the admitted one |

`isDiscoverable` is true while the community is listed and at least one proof is valid. A new proof never puts a community back on the list. None of this touches posting: the posts contract asks only for the publisher and the configuration revision.

A proof is the word of the verifier. The contract checks revisions and times, not DNS, HTTPS or Handshake. An observation must be later than the previous one and than any withdrawal, and not older than the last change of the address or the controller. `setVerificationRoles` changes the verifiers and keeps their proofs. After a verifier's key is stolen, `invalidateWeb2Proofs` or `invalidateHnsProofs` replaces that verifier and ends every proof of that kind, and only later observations count.

A new community is neither verified nor listed, and its site does not depend on either. `services/directory-verification-recheck-runner.ts` is a tool for those who run the directory. It reads `/.well-known/pirate-client.json` at the web address, compares the community ID and the address in it, and records or renews the proof with the verifier's key. It withdraws a proof only if its configuration allows that, and never because the address cannot be reached. No setup or service starts this tool, it cannot check a Handshake name by itself, and nothing here lists a community.

## Reading the directory

`readWeb2Community` in `packages/community/web2-directory-reader.ts` reads a community at the chain's safe block, or at the newest block during a setup. It goes through all configurations in order, and checks each file against its digest, its event and the transaction receipt, and the last one against the state of the contract. It refuses the community if anything differs. A profile with schema `pirate.web2-directory/3` names the contract, the digests of its code and interface, and the community.

The caller says how old the safe block may be. If it is older, the result has the status `unavailable`. That says something about the chain connection and nothing about the community.
