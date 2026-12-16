// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {LearningV5Fixture, V5Vm} from "../LearningResultsV5.t.sol";
import {ICommunityPostsV1 as Posts} from "../../../contracts/interfaces/community/ICommunityPostsV1.sol";
import {DanceVerdictAuthorityV2} from "../../../contracts/dance/DanceVerdictAuthorityV2.sol";
import {DanceVerdictWireV2 as Wire} from "../../../contracts/dance/DanceVerdictWireV2.sol";
import {DanceCapturePolicyV2} from "../../../contracts/dance/DanceCapturePolicyV2.sol";
import {DanceVerdictsV2} from "../../../contracts/dance/DanceVerdictsV2.sol";

abstract contract DanceV2Fixture is LearningV5Fixture {
    bytes32 constant POST = keccak256("song");
    bytes32 constant DIGEST = bytes32(0x05b3abf2579a5eb66403cd78be557fd860633a1fe2103c7642030defe32c657f);
    bytes32 constant CAPTURE = keccak256("fixture-capture");
    bytes32 constant RECORDING = bytes32(0x3019142fc566b86f6b31099bcb5a40d3a16b5adb13ce8021a8ab18be55e2dd1a);
    uint64 constant REVIEW_MS = 604_800_000;
    uint64 constant TEN_YEARS_SECONDS = 10 * 365 * 86_400;

    DanceCapturePolicyV2 policy;
    DanceVerdictsV2 dance;
    address reviewer;
    bytes32 learnerAccount;
    bytes32 reviewerAccount;
    bytes32 ownerAccount;
    uint256 private commandSequence;

    function deployDancePair() internal {
        policy = DanceCapturePolicyV2(deployArtifact("out/DanceCapturePolicyV2.sol/DanceCapturePolicyV2.json", ""));
        DanceVerdictAuthorityV2.Deployment memory pins = DanceVerdictAuthorityV2.Deployment(
            communityId,
            address(directory),
            address(directory).codehash,
            address(learning),
            address(learning).codehash,
            address(posts),
            address(posts).codehash
        );
        dance = DanceVerdictsV2(
            deployArtifact(
                "out/DanceVerdictsV2.sol/DanceVerdictsV2.json",
                abi.encode(pins, policy, address(policy).codehash)
            )
        );
    }

    function setUp() public virtual override {
        setUpBaseUnregistered();
        deployDancePair();
        registerRev1(PUBLISHER);
        admitRev2(PUBLISHER, address(learning));

        vm.prank(PUBLISHER);
        posts.publishRevision(communityId, POST, 0, 2, keccak256("author"), Posts.Kind.Song, DIGEST, URI);

        configure(0, 2, OWNER, OWNER);
        reviewer = vm.addr(REVIEWER_KEY);
        vm.warp(block.timestamp + 3);
        learnerAccount = accountCommitment(learner, "fixture-learner");
        reviewerAccount = accountCommitment(reviewer, "fixture-reviewer");
        ownerAccount = accountCommitment(OWNER, "fixture-owner");
        bind(learnerAccount, learner, true);
        bind(reviewerAccount, reviewer, true);
        bind(ownerAccount, OWNER, true);
        grant(0, uint64(block.timestamp + 10 days));
    }

    function domain() internal view returns (Wire.Domain memory) {
        return Wire.Domain(block.chainid, address(dance), communityId);
    }

    function id() internal returns (bytes32) {
        return bytes32(++commandSequence);
    }

    function hash(Wire.Operation operation, address caller, bytes32 command, bytes memory encoded)
        internal
        view
        returns (bytes32)
    {
        return Wire.commandHash(domain(), operation, caller, command, encoded);
    }

    function accountCommitment(address wallet, string memory account) internal view returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("pirate.dance-account/2"),
                block.chainid,
                address(dance),
                communityId,
                keccak256(bytes(account)),
                wallet
            )
        );
    }

    function configure(uint64 ownerEpoch, uint64 revision, address controller, address ownerWallet) internal {
        Wire.ConfigureOwner memory p = Wire.ConfigureOwner(
            ownerEpoch,
            revision,
            controller,
            PUBLISHER,
            address(learning),
            ownerWallet,
            uint64(block.timestamp),
            uint64(block.timestamp) + TEN_YEARS_SECONDS
        );
        bytes32 command = id();
        bytes32 digest = hash(Wire.Operation.ConfigureOwner, controller, command, abi.encode(p));
        vm.prank(controller);
        dance.configureOwner(command, digest, p);
    }

    function bind(bytes32 account, address wallet, bool active) internal {
        mutateBinding(
            Wire.BindIdentity(1, 2, account, wallet, 0, 0, 0, 0, Wire.singletonId(domain(), account), 0, true, active)
        );
    }

    function mutateBinding(Wire.BindIdentity memory p) internal {
        bytes32 command = id();
        bytes32 digest = hash(Wire.Operation.BindIdentity, PUBLISHER, command, abi.encode(p));
        vm.prank(PUBLISHER);
        dance.bindIdentity(command, digest, p);
    }

    function grant(uint64 priorEpoch, uint64 expires) internal returns (bytes32 command, bytes32 digest) {
        Wire.GrantReviewer memory p = Wire.GrantReviewer(1, 2, reviewer, priorEpoch, expires);
        command = id();
        digest = hash(Wire.Operation.GrantReviewer, OWNER, command, abi.encode(p));
        vm.prank(OWNER);
        dance.grantReviewer(command, digest, p);
    }

    function revoke(uint64 priorEpoch) internal {
        Wire.RevokeReviewer memory p = Wire.RevokeReviewer(1, 2, reviewer, priorEpoch);
        bytes32 command = id();
        bytes32 digest = hash(Wire.Operation.RevokeReviewer, OWNER, command, abi.encode(p));
        vm.prank(OWNER);
        dance.revokeReviewer(command, digest, p);
    }

    function nowMs() internal view returns (uint64) {
        return uint64(block.timestamp) * 1000;
    }

    function registration(bytes32 captureId, bytes32 recording, uint64 opens, uint64 cutoff)
        internal
        view
        returns (Wire.RegisterSubmission memory p)
    {
        Wire.Domain memory d = domain();
        Wire.Capture memory cap;
        cap.captureId = captureId;
        cap.accountCommitment = learnerAccount;
        cap.learner = learner;
        cap.identityEpoch = 1;
        cap.groupId = Wire.singletonId(d, learnerAccount);
        cap.groupEpoch = 1;
        cap.reservedAtMs = nowMs() - 2000;
        cap.song = Wire.Song(
            block.chainid,
            address(posts),
            communityId,
            POST,
            1,
            DIGEST,
            bytes32(0x6ed8919ce20490a5e3ad8630a4fab69475297abd07db73918dd5f36fcfaeb11b)
        );
        cap.referenceSelection.durationSamples = 288_000;
        if (opens != 0) {
            cap.offer = Wire.Offer(
                true,
                keccak256("offer-id"),
                bytes32(0xeae88cf8897024f748f042324bad6dffd4f0f69bdd4f7bea1cd6e6f21bef5610),
                dance.sourceHash(),
                opens,
                cutoff
            );
        }
        p.capture = cap;
        p.submission.trustedSubmittedAtMs = nowMs();
        p.submission.reviewDeadlineMs = nowMs() + REVIEW_MS;
        p.submission.mediaExpiresAtMs = p.submission.reviewDeadlineMs;
        p.submission.mediaGeneration = 2;
        p.submission.mediaIdCommitment = keccak256(
            abi.encode(
                keccak256("pirate.dance-media-id/2"), d.chainId, d.verifier, d.communityId, keccak256("fixture-media")
            )
        );
        p.recordingSha256 = recording;
        p.expectedOwnerEpoch = 1;
        p.expectedConfigurationRevision = 2;
        return seal(p);
    }

    function seal(Wire.RegisterSubmission memory p) internal view returns (Wire.RegisterSubmission memory) {
        Wire.Domain memory d = domain();
        p.submission.submissionId = Wire.submissionId(d, p.capture.learner, p.capture.captureId);
        p.submission.captureHash = Wire.captureHash(d, p.capture);
        p.submission.mediaBindingHash = Wire.mediaBindingHash(
            d, p.submission.captureHash, p.submission.mediaIdCommitment, p.submission.mediaGeneration, p.recordingSha256
        );
        p.submission.recordingReplayKey = Wire.recordingReplayKey(d, p.recordingSha256);
        p.submission.recordingBindingHash =
            Wire.recordingBindingHash(d, p.recordingSha256, p.submission.mediaBindingHash);
        return p;
    }

    function submit(Wire.RegisterSubmission memory p) internal returns (DanceVerdictAuthorityV2.Receipt memory) {
        bytes memory encoded = abi.encode(p);
        bytes32 command = id();
        bytes32 digest = hash(Wire.Operation.RegisterSubmission, PUBLISHER, command, encoded);
        vm.prank(PUBLISHER);
        return dance.registerSubmission(command, digest, encoded);
    }

    function decisionFor(
        bytes32 submission,
        uint8 category,
        bytes32 reviewerAcct,
        address reviewerWallet_,
        uint64 roleEpoch
    ) internal view returns (Wire.CommitVerdict memory p) {
        p.decision = Wire.Decision(
            submission,
            category,
            reviewerAcct,
            reviewerWallet_,
            1,
            Wire.singletonId(domain(), reviewerAcct),
            1,
            1,
            roleEpoch,
            1,
            nowMs(),
            2,
            0
        );
    }

    function decision(bytes32 submission, uint8 category) internal view returns (Wire.CommitVerdict memory p) {
        return decisionFor(submission, category, reviewerAccount, reviewer, 1);
    }

    function review(Wire.CommitVerdict memory p) internal returns (DanceVerdictAuthorityV2.Receipt memory) {
        bytes memory encoded = abi.encode(p);
        bytes32 command = id();
        bytes32 digest = hash(Wire.Operation.CommitVerdict, PUBLISHER, command, encoded);
        vm.prank(PUBLISHER);
        return dance.commitVerdict(command, digest, encoded);
    }

    function invalidate(bytes32 captureId, address wallet, address caller, uint64 expectedMedia)
        internal
        returns (DanceVerdictAuthorityV2.Receipt memory)
    {
        Wire.InvalidateSubmission memory p = Wire.InvalidateSubmission(captureId, wallet, expectedMedia, 1);
        bytes32 command = id();
        bytes32 digest = hash(Wire.Operation.InvalidateSubmission, caller, command, abi.encode(p));
        vm.prank(caller);
        return dance.invalidateSubmission(command, digest, p);
    }
}

contract DanceVerdictsV2Test is DanceV2Fixture {
    function testDanceRuntimeEvidenceAndAllConstructorPins() public {
        require(dance.communityId() == communityId && address(dance.directory()) == address(directory));
        require(dance.directoryRuntimeHash() == address(directory).codehash);
        require(
            address(dance.learningRecords()) == address(learning)
                && dance.learningRecordsRuntimeHash() == address(learning).codehash
        );
        require(address(dance.posts()) == address(posts) && dance.postsRuntimeHash() == address(posts).codehash);
        require(dance.deploymentBlock() == block.number && dance.isAdmitted());
        require(
            address(dance.capturePolicy()) == address(policy)
                && dance.capturePolicyRuntimeHash() == address(policy).codehash
        );
        require(
            dance.EXECUTION_RULE() == keccak256("directory-current-publisher/1") && dance.VERSION() == 2
                && policy.VERSION() == 2
        );
        DanceVerdictAuthorityV2.Deployment memory pins = DanceVerdictAuthorityV2.Deployment(
            communityId,
            address(directory),
            address(directory).codehash,
            address(learning),
            address(learning).codehash,
            address(posts),
            address(posts).codehash
        );
        emit RuntimeEvidence(
            "DanceVerdictsV2", address(dance).code, abi.encode(pins, policy, address(policy).codehash)
        );
        emit RuntimeEvidence("DanceCapturePolicyV2", address(policy).code, "");
    }

    function testConstructorBeforeRev2SucceedsAndEveryMutationAndSourceHashRevertsUntilAdmitted() public {
        setUpBaseUnregistered();
        deployDancePair();
        reviewer = vm.addr(REVIEWER_KEY);
        learnerAccount = accountCommitment(learner, "pre-rev2-learner");
        reviewerAccount = accountCommitment(reviewer, "pre-rev2-reviewer");

        // Pre-registration: unadmitted view + sourceHash reverts + all 10 mutating functions revert InvalidSource.
        require(!dance.isAdmitted());
        vm.expectRevert(DanceVerdictAuthorityV2.InvalidSource.selector);
        dance.sourceHash();
        _expectAllTenMutationsRevertInvalidSource(1, 0);

        // At rev 1 (learningRecords == address(0)): still unadmitted; all 10 mutating functions revert InvalidSource.
        registerRev1(PUBLISHER);
        require(!dance.isAdmitted());
        vm.expectRevert(DanceVerdictAuthorityV2.InvalidSource.selector);
        dance.sourceHash();
        _expectAllTenMutationsRevertInvalidSource(1, 0);

        // Admit at rev 2: isAdmitted flips true, sourceHash succeeds, and full flow works with no grants.
        admitRev2(PUBLISHER, address(learning));
        require(dance.isAdmitted());
        bytes32 expectedSource = dance.sourceHash();
        require(expectedSource != 0);

        vm.prank(PUBLISHER);
        posts.publishRevision(communityId, POST, 0, 2, keccak256("author"), Posts.Kind.Song, DIGEST, URI);

        configure(0, 2, OWNER, OWNER);
        vm.warp(block.timestamp + 3);
        ownerAccount = accountCommitment(OWNER, "pre-rev2-owner");
        bind(learnerAccount, learner, true);
        bind(ownerAccount, OWNER, true);
        Wire.RegisterSubmission memory p = registration(CAPTURE, RECORDING, 0, 0);
        submit(p);
        review(decisionFor(p.submission.submissionId, 1, ownerAccount, OWNER, 1));
        (,,,,, uint8 category,) = dance.verdicts(p.submission.submissionId);
        require(category == 1);
    }

    function _expectAllTenMutationsRevertInvalidSource(uint64 rev, uint64 ownerEpoch) private {
        // 1. configureOwner
        {
            Wire.ConfigureOwner memory p = Wire.ConfigureOwner(
                ownerEpoch,
                rev,
                OWNER,
                PUBLISHER,
                address(learning),
                OWNER,
                uint64(block.timestamp),
                uint64(block.timestamp) + TEN_YEARS_SECONDS
            );
            bytes32 cmd = id();
            bytes32 dig = hash(Wire.Operation.ConfigureOwner, OWNER, cmd, abi.encode(p));
            vm.prank(OWNER);
            vm.expectRevert(DanceVerdictAuthorityV2.InvalidSource.selector);
            dance.configureOwner(cmd, dig, p);
        }
        // 2. grantReviewer
        {
            Wire.GrantReviewer memory p =
                Wire.GrantReviewer(ownerEpoch == 0 ? 1 : ownerEpoch, rev, reviewer, 0, uint64(block.timestamp + 10 days));
            bytes32 cmd = id();
            bytes32 dig = hash(Wire.Operation.GrantReviewer, OWNER, cmd, abi.encode(p));
            vm.prank(OWNER);
            vm.expectRevert(DanceVerdictAuthorityV2.InvalidSource.selector);
            dance.grantReviewer(cmd, dig, p);
        }
        // 3. revokeReviewer
        {
            Wire.RevokeReviewer memory p = Wire.RevokeReviewer(ownerEpoch == 0 ? 1 : ownerEpoch, rev, reviewer, 0);
            bytes32 cmd = id();
            bytes32 dig = hash(Wire.Operation.RevokeReviewer, OWNER, cmd, abi.encode(p));
            vm.prank(OWNER);
            vm.expectRevert(DanceVerdictAuthorityV2.InvalidSource.selector);
            dance.revokeReviewer(cmd, dig, p);
        }
        // 4. bindIdentity
        {
            Wire.BindIdentity memory p = Wire.BindIdentity(
                ownerEpoch == 0 ? 1 : ownerEpoch,
                rev,
                learnerAccount,
                learner,
                0,
                0,
                0,
                0,
                Wire.singletonId(domain(), learnerAccount),
                0,
                true,
                true
            );
            bytes32 cmd = id();
            bytes32 dig = hash(Wire.Operation.BindIdentity, PUBLISHER, cmd, abi.encode(p));
            vm.prank(PUBLISHER);
            vm.expectRevert(DanceVerdictAuthorityV2.InvalidSource.selector);
            dance.bindIdentity(cmd, dig, p);
        }
        // 5. mergeGroups
        {
            Wire.MergeGroups memory p = Wire.MergeGroups(
                ownerEpoch == 0 ? 1 : ownerEpoch,
                rev,
                Wire.singletonId(domain(), learnerAccount),
                1,
                Wire.singletonId(domain(), reviewerAccount),
                1,
                keccak256("merged")
            );
            bytes32 cmd = id();
            bytes32 dig = hash(Wire.Operation.MergeGroups, PUBLISHER, cmd, abi.encode(p));
            vm.prank(PUBLISHER);
            vm.expectRevert(DanceVerdictAuthorityV2.InvalidSource.selector);
            dance.mergeGroups(cmd, dig, p);
        }
        // 6. setReference
        {
            Wire.SetReference memory p = Wire.SetReference(
                ownerEpoch == 0 ? 1 : ownerEpoch, rev, keccak256("ref-1"), 0, 1, keccak256("layout"), true
            );
            bytes32 cmd = id();
            bytes32 dig = hash(Wire.Operation.SetReference, PUBLISHER, cmd, abi.encode(p));
            vm.prank(PUBLISHER);
            vm.expectRevert(DanceVerdictAuthorityV2.InvalidSource.selector);
            dance.setReference(cmd, dig, p);
        }
        // 7. registerSubmission
        {
            Wire.RegisterSubmission memory p;
            p.expectedOwnerEpoch = ownerEpoch == 0 ? 1 : ownerEpoch;
            p.expectedConfigurationRevision = rev;
            bytes memory encoded = abi.encode(p);
            bytes32 cmd = id();
            bytes32 dig = hash(Wire.Operation.RegisterSubmission, PUBLISHER, cmd, encoded);
            vm.prank(PUBLISHER);
            vm.expectRevert(DanceVerdictAuthorityV2.InvalidSource.selector);
            dance.registerSubmission(cmd, dig, encoded);
        }
        // 8. commitVerdict
        {
            Wire.CommitVerdict memory p;
            p.decision.expectedOwnerEpoch = ownerEpoch == 0 ? 1 : ownerEpoch;
            p.decision.expectedConfigurationRevision = rev;
            bytes memory encoded = abi.encode(p);
            bytes32 cmd = id();
            bytes32 dig = hash(Wire.Operation.CommitVerdict, PUBLISHER, cmd, encoded);
            vm.prank(PUBLISHER);
            vm.expectRevert(DanceVerdictAuthorityV2.InvalidSource.selector);
            dance.commitVerdict(cmd, dig, encoded);
        }
        // 9. invalidateSubmission (both learner and publisher must revert InvalidSource)
        {
            Wire.InvalidateSubmission memory p = Wire.InvalidateSubmission(CAPTURE, learner, 0, 1);
            bytes32 cmdLearner = id();
            bytes32 digLearner = hash(Wire.Operation.InvalidateSubmission, learner, cmdLearner, abi.encode(p));
            vm.prank(learner);
            vm.expectRevert(DanceVerdictAuthorityV2.InvalidSource.selector);
            dance.invalidateSubmission(cmdLearner, digLearner, p);

            bytes32 cmdPub = id();
            bytes32 digPub = hash(Wire.Operation.InvalidateSubmission, PUBLISHER, cmdPub, abi.encode(p));
            vm.prank(PUBLISHER);
            vm.expectRevert(DanceVerdictAuthorityV2.InvalidSource.selector);
            dance.invalidateSubmission(cmdPub, digPub, p);
        }
        // 10. invalidateRules (controller must revert InvalidSource)
        {
            Wire.InvalidateRules memory p = Wire.InvalidateRules(0, ownerEpoch, rev);
            bytes32 cmd = id();
            bytes32 dig = hash(Wire.Operation.InvalidateRules, OWNER, cmd, abi.encode(p));
            vm.prank(OWNER);
            vm.expectRevert(DanceVerdictAuthorityV2.InvalidSource.selector);
            dance.invalidateRules(cmd, dig, p);
        }
    }

    function testPublisherCommitsVerdictWithNoGrantsAndExactReplayReturnsOriginalReceipt() public {
        Wire.RegisterSubmission memory p = registration(CAPTURE, RECORDING, 0, 0);
        submit(p);
        Wire.CommitVerdict memory v = decision(p.submission.submissionId, 1);
        bytes memory encoded = abi.encode(v);
        bytes32 command = id();
        bytes32 digest = hash(Wire.Operation.CommitVerdict, PUBLISHER, command, encoded);
        vm.recordLogs();
        vm.prank(PUBLISHER);
        DanceVerdictAuthorityV2.Receipt memory first = dance.commitVerdict(command, digest, encoded);
        V5Vm.Log[] memory logs = vm.getRecordedLogs();
        require(logs.length == 2);

        vm.warp(block.timestamp + 31 days);
        vm.recordLogs();
        vm.prank(PUBLISHER);
        DanceVerdictAuthorityV2.Receipt memory replay = dance.commitVerdict(command, digest, encoded);
        require(keccak256(abi.encode(first)) == keccak256(abi.encode(replay)) && vm.getRecordedLogs().length == 0);
        (,,,, uint64 at, uint8 verdict,) = dance.verdicts(p.submission.submissionId);
        require(at == first.committedAtSeconds && verdict == 1);
    }

    function testOwnerImplicitlyReviewsWithoutGrantReviewerAndSelfReviewReverts() public {
        Wire.RegisterSubmission memory p = registration(CAPTURE, RECORDING, 0, 0);
        submit(p);
        Wire.GrantReviewer memory selfGrant = Wire.GrantReviewer(1, 2, learner, 0, uint64(block.timestamp + 10 days));
        bytes32 grantCmd = id();
        bytes32 grantDig = hash(Wire.Operation.GrantReviewer, OWNER, grantCmd, abi.encode(selfGrant));
        vm.prank(OWNER);
        dance.grantReviewer(grantCmd, grantDig, selfGrant);

        Wire.CommitVerdict memory selfDecision = decisionFor(p.submission.submissionId, 1, learnerAccount, learner, 1);
        vm.expectRevert(DanceCapturePolicyV2.SelfReview.selector);
        review(selfDecision);

        review(decisionFor(p.submission.submissionId, 1, ownerAccount, OWNER, 1));
        (,,, address revWallet,, uint8 category,) = dance.verdicts(p.submission.submissionId);
        require(revWallet == OWNER && category == 1);
    }

    function testRegistryReplacementBlocksAllMutationsAndSourceHash() public {
        Wire.RegisterSubmission memory p = registration(CAPTURE, RECORDING, 0, 0);
        submit(p);
        admitRev2(PUBLISHER, address(0));
        require(!dance.isAdmitted());
        vm.expectRevert(DanceVerdictAuthorityV2.InvalidSource.selector);
        dance.sourceHash();
        _expectAllTenMutationsRevertInvalidSource(3, 1);
    }

    function testDirectoryReplacementBlocksAllMutationsAndSourceHash() public {
        Wire.RegisterSubmission memory p = registration(CAPTURE, RECORDING, 0, 0);
        submit(p);
        vm.etch(address(directory), hex"00");
        require(!dance.isAdmitted());
        vm.expectRevert(DanceVerdictAuthorityV2.InvalidSource.selector);
        dance.sourceHash();
        _expectAllTenMutationsRevertInvalidSource(2, 1);
    }

    function testCapturePolicyReplacementBlocksAllMutationsAndSourceHash() public {
        vm.etch(address(policy), hex"00");
        require(!dance.isAdmitted());
        vm.expectRevert(DanceVerdictAuthorityV2.InvalidSource.selector);
        dance.sourceHash();
        _expectAllTenMutationsRevertInvalidSource(2, 1);
    }

    function testDifferentCommandIdCannotCreateSecondVerdict() public {
        Wire.RegisterSubmission memory p = registration(CAPTURE, RECORDING, 0, 0);
        submit(p);
        review(decision(p.submission.submissionId, 1));
        Wire.CommitVerdict memory v = decision(p.submission.submissionId, 2);
        vm.expectRevert(DanceVerdictsV2.VerdictAlreadyCommitted.selector);
        review(v);
    }

    function executeVerdictAs(address publisher, Wire.CommitVerdict memory p) private {
        bytes32 command = id();
        bytes memory encoded = abi.encode(p);
        bytes32 digest = hash(Wire.Operation.CommitVerdict, publisher, command, encoded);
        vm.prank(publisher);
        dance.commitVerdict(command, digest, encoded);
    }

    function testPublisherRotationRequiresRefreshedOwnerAndReviewer() public {
        Wire.RegisterSubmission memory p = registration(CAPTURE, RECORDING, 0, 0);
        submit(p);
        Wire.CommitVerdict memory v = decision(p.submission.submissionId, 1);
        address b = address(0x222);
        admitRev2(b, address(learning));
        vm.expectRevert(DanceVerdictAuthorityV2.Unauthorized.selector);
        executeVerdictAs(PUBLISHER, v);
        vm.expectRevert(DanceVerdictAuthorityV2.StaleContext.selector);
        executeVerdictAs(b, v);
        Wire.ConfigureOwner memory owner = Wire.ConfigureOwner(
            1,
            3,
            OWNER,
            b,
            address(learning),
            OWNER,
            uint64(block.timestamp),
            uint64(block.timestamp) + TEN_YEARS_SECONDS
        );
        bytes32 command = id();
        bytes32 digest = hash(Wire.Operation.ConfigureOwner, OWNER, command, abi.encode(owner));
        vm.prank(OWNER);
        dance.configureOwner(command, digest, owner);
        v.decision.expectedOwnerEpoch = 2;
        v.decision.expectedConfigurationRevision = 3;
        vm.expectRevert(DanceVerdictAuthorityV2.Unauthorized.selector);
        executeVerdictAs(b, v);
        Wire.GrantReviewer memory reviewerRole = Wire.GrantReviewer(
            2, 3, reviewer, 1, uint64(block.timestamp + 10 days)
        );
        command = id();
        digest = hash(Wire.Operation.GrantReviewer, OWNER, command, abi.encode(reviewerRole));
        vm.prank(OWNER);
        dance.grantReviewer(command, digest, reviewerRole);
        v.decision.expectedReviewerRoleEpoch = 2;
        executeVerdictAs(b, v);
        (,,,,, uint8 category,) = dance.verdicts(p.submission.submissionId);
        require(category == 1);
    }

    function testSameCommandIdChangedPayloadConflictsBeforeAnyNewEffect() public {
        Wire.RegisterSubmission memory p = registration(CAPTURE, RECORDING, 0, 0);
        bytes memory encoded = abi.encode(p);
        bytes32 command = id();
        bytes32 digest = hash(Wire.Operation.RegisterSubmission, PUBLISHER, command, encoded);
        vm.prank(PUBLISHER);
        dance.registerSubmission(command, digest, encoded);
        p.recordingSha256 = keccak256("changed");
        encoded = abi.encode(p);
        digest = hash(Wire.Operation.RegisterSubmission, PUBLISHER, command, encoded);
        vm.prank(PUBLISHER);
        vm.expectRevert(DanceVerdictAuthorityV2.CommandConflict.selector);
        dance.registerSubmission(command, digest, encoded);
    }

    function testInvalidateSubmissionAndInvalidateRulesWorkWhenAdmitted() public {
        Wire.RegisterSubmission memory p = registration(CAPTURE, RECORDING, 0, 0);
        submit(p);
        invalidate(CAPTURE, learner, learner, 1);
        (, bool ready, uint8 reason) = dance.media(p.submission.submissionId);
        require(!ready && reason == 1);

        Wire.InvalidateRules memory ir = Wire.InvalidateRules(0, 1, 2);
        bytes32 cmd = id();
        bytes32 dig = hash(Wire.Operation.InvalidateRules, OWNER, cmd, abi.encode(ir));
        vm.prank(OWNER);
        dance.invalidateRules(cmd, dig, ir);
        require(dance.rulesEpoch() == 1);
    }

    function testDelayedSubmissionPreservesSealAnchoredReviewDeadline() public {
        bytes32 captureId = keccak256("delayed-submit-seal-deadline");
        bytes32 recording = keccak256("delayed-submit-recording");
        Wire.RegisterSubmission memory p = registration(captureId, recording, 0, 0);
        uint64 sealedAtMs = p.capture.reservedAtMs + 1000;
        p.submission.reviewDeadlineMs = sealedAtMs + REVIEW_MS;
        p.submission.mediaExpiresAtMs = p.submission.reviewDeadlineMs;
        p = seal(p);
        submit(p);
        (, bytes memory subAbi,) = dance.registrationOf(p.submission.submissionId);
        Wire.Submission memory stored = abi.decode(subAbi, (Wire.Submission));
        require(stored.reviewDeadlineMs == sealedAtMs + REVIEW_MS);
        require(stored.trustedSubmittedAtMs == p.submission.trustedSubmittedAtMs);

        Wire.RegisterSubmission memory tooLate =
            registration(keccak256("too-late-deadline"), keccak256("rec-too-late"), 0, 0);
        tooLate.submission.reviewDeadlineMs = tooLate.submission.trustedSubmittedAtMs + REVIEW_MS + 1;
        tooLate.submission.mediaExpiresAtMs = tooLate.submission.reviewDeadlineMs;
        tooLate = seal(tooLate);
        vm.expectRevert(DanceCapturePolicyV2.InvalidWindow.selector);
        submit(tooLate);

        Wire.RegisterSubmission memory tooEarly =
            registration(keccak256("too-early-deadline"), keccak256("rec-too-early"), 0, 0);
        tooEarly.submission.reviewDeadlineMs = tooEarly.capture.reservedAtMs + REVIEW_MS - 1;
        tooEarly.submission.mediaExpiresAtMs = tooEarly.submission.reviewDeadlineMs;
        tooEarly = seal(tooEarly);
        vm.expectRevert(DanceCapturePolicyV2.InvalidWindow.selector);
        submit(tooEarly);
    }

    function _assertWindowVerdict(bytes32 subId, uint64 expectedMs, bool expectedWithin) private view {
        (,,,, uint64 at, uint8 category, bool inWindow) = dance.verdicts(subId);
        require(at * 1000 == expectedMs && category == 1 && inWindow == expectedWithin);
    }

    function testOfferWindowExactSecondBoundaries() public {
        // Pre-open commits do not revert in DanceVerdictsV2.sol:178-194; they commit
        // as historical Pass (category == 1) with withinFrozenOfferWindow == false.
        uint64 opens = nowMs() + 1000;
        uint64 cutoff = opens + 10_000;

        // 1. One second before open (nowMs == opens - 1000): ineligible.
        {
            Wire.RegisterSubmission memory preOpen =
                registration(keccak256("v2-boundary-pre-open"), keccak256("v2-rec-pre-open"), opens, cutoff);
            submit(preOpen);
            review(decision(preOpen.submission.submissionId, 1));
            _assertWindowVerdict(preOpen.submission.submissionId, opens - 1000, false);
        }

        // 2. Exact open second (nowMs == opens): eligible (inclusive lower bound).
        vm.warp(opens / 1000);
        {
            Wire.RegisterSubmission memory atOpen =
                registration(keccak256("v2-boundary-at-open"), keccak256("v2-rec-at-open"), opens, cutoff);
            submit(atOpen);
            review(decision(atOpen.submission.submissionId, 1));
            _assertWindowVerdict(atOpen.submission.submissionId, opens, true);
        }

        // 3. One second before cutoff (nowMs == cutoff - 1000): eligible.
        // Also register the at-cutoff and after-cutoff takes before cutoff with
        // reviewer intent accepted prior to cutoff.
        vm.warp((cutoff - 1000) / 1000);
        {
            Wire.RegisterSubmission memory beforeCutoff =
                registration(keccak256("v2-boundary-before-cutoff"), keccak256("v2-rec-before-cutoff"), opens, cutoff);
            submit(beforeCutoff);
            review(decision(beforeCutoff.submission.submissionId, 1));
            _assertWindowVerdict(beforeCutoff.submission.submissionId, cutoff - 1000, true);
        }

        Wire.RegisterSubmission memory atCutoff =
            registration(keccak256("v2-boundary-at-cutoff"), keccak256("v2-rec-at-cutoff"), opens, cutoff);
        submit(atCutoff);
        Wire.CommitVerdict memory vAtCutoff = decision(atCutoff.submission.submissionId, 1);

        Wire.RegisterSubmission memory afterCutoff =
            registration(keccak256("v2-boundary-after-cutoff"), keccak256("v2-rec-after-cutoff"), opens, cutoff);
        submit(afterCutoff);
        Wire.CommitVerdict memory vAfterCutoff = decision(afterCutoff.submission.submissionId, 1);

        // 4. Exact cutoff second (nowMs == cutoff): ineligible (exclusive upper bound).
        vm.warp(cutoff / 1000);
        review(vAtCutoff);
        _assertWindowVerdict(atCutoff.submission.submissionId, cutoff, false);

        // 5. One second after cutoff (nowMs == cutoff + 1000): ineligible.
        vm.warp((cutoff + 1000) / 1000);
        review(vAfterCutoff);
        _assertWindowVerdict(afterCutoff.submission.submissionId, cutoff + 1000, false);
    }
}
