// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {LearningResultsV5 as L} from "../../contracts/LearningResultsV5.sol";
import {CommunityDirectoryV3} from "../../contracts/community/CommunityDirectoryV3.sol";
import {ICommunityDirectoryV3 as D} from "../../contracts/interfaces/community/ICommunityDirectoryV3.sol";
import {ICommunityDirectoryV1 as V1} from "../../contracts/interfaces/community/ICommunityDirectoryV1.sol";
import {CommunityPostsV1} from "../../contracts/community/CommunityPostsV1.sol";

interface V5Vm {
    struct Log {
        bytes32[] topics;
        bytes data;
        address emitter;
    }
    function addr(uint256) external returns (address);
    function prank(address) external;
    function warp(uint256) external;
    function chainId(uint256) external;
    function expectRevert(bytes4) external;
    function expectRevert(bytes calldata) external;
    function etch(address, bytes calldata) external;
    function getCode(string calldata) external view returns (bytes memory);
    function recordLogs() external;
    function getRecordedLogs() external returns (Log[] memory);
}

abstract contract LearningV5Fixture {
    event RuntimeEvidence(string contractName, bytes runtime, bytes constructorArgs);
    V5Vm constant vm = V5Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address constant OWNER = address(0x101);
    address constant PUBLISHER = address(0x102);
    address constant REGISTRAR = address(0x103);
    uint256 constant LEARNER_KEY = 0x123ab;
    uint256 constant REVIEWER_KEY = 0x456ab;
    bytes32 constant KEY = keccak256("web2-activation-community");
    bytes32 constant ORIGIN_HASH = bytes32(0x5ea1c1496ae485da327664ced22f2dc35ee4cb01633fdd083e2153569fcb3a78);
    string constant URI = "ipfs://bafkreigh2akiscaildc6c3bwi6f6t3kp34lwd77d5ppf2v3atx7q7hkwgy";

    CommunityDirectoryV3 directory;
    L learning;
    CommunityPostsV1 posts;
    bytes32 communityId;
    address learner;

    function deployArtifact(string memory artifact, bytes memory args) internal returns (address result) {
        bytes memory code = bytes.concat(vm.getCode(artifact), args);
        assembly ("memory-safe") { result := create(0, add(code, 32), mload(code)) }
        require(result != address(0), "fixture_deploy");
    }

    function setUpBaseUnregistered() internal {
        vm.chainId(31337);
        vm.warp(1793552400 + 10 days);
        directory = CommunityDirectoryV3(
            deployArtifact("out/CommunityDirectoryV3.sol/CommunityDirectoryV3.json", abi.encode(address(this)))
        );
        communityId = directory.communityIdFor(KEY);
        learning = L(
            deployArtifact(
                "out/LearningResultsV5.sol/LearningResultsV5.json",
                abi.encode(address(directory), address(directory).codehash, communityId)
            )
        );
        posts = CommunityPostsV1(
            deployArtifact("out/CommunityPostsV1.sol/CommunityPostsV1.json", abi.encode(address(directory)))
        );
        directory.configureRegistrar(REGISTRAR, uint64(block.timestamp + 1 days), 10, 0);
        learner = vm.addr(LEARNER_KEY);
    }

    function registerRev1(address publisher) internal {
        vm.prank(REGISTRAR);
        require(
            directory.registerHostedCommunity(
                D.HostingBinding(KEY, keccak256("installation")), config(publisher, address(0)), ORIGIN_HASH, 1
            ) == communityId
        );
    }

    function admitRev2(address publisher, address records) internal {
        uint64 currentRev = directory.getCommunity(communityId).configurationRevision;
        vm.prank(OWNER);
        directory.configureHostedCommunity(communityId, currentRev, config(publisher, records), ORIGIN_HASH);
    }

    function setUp() public virtual {
        setUpBaseUnregistered();
        registerRev1(PUBLISHER);
        admitRev2(PUBLISHER, address(learning));
    }

    function config(address publisher, address records) internal pure returns (V1.Configuration memory) {
        return V1.Configuration(
            OWNER,
            publisher,
            address(0),
            records,
            bytes32(0xb0d4913f313bf0e18b6ec2d81d84ff748bdd415a26cb32243978b22b248567bc),
            URI
        );
    }
}

contract LearningResultsV5Test is LearningV5Fixture {
    function setUp() public override {
        super.setUp();
        vm.prank(OWNER);
        learning.setGrader(PUBLISHER, 1, true, 2);
        vm.prank(OWNER);
        learning.setGrader(PUBLISHER, 2, true, 2);
    }

    function result() internal view returns (L.Result memory r) {
        r = L.Result(
            keccak256("session"),
            learner,
            L.Song(block.chainid, address(posts), communityId, keccak256("song")),
            bytes32(0xed7002b439e9ac845f22357d822bac1444730fbdb6016d3ec9432297b9ec9f73),
            keccak256(hex"0001"),
            1,
            1,
            PUBLISHER,
            bytes32(0x6c95538d8e8c70504d144272598e7682d7c215f8b0f7359261ba3d828c36ce49),
            bytes32(0),
            uint64(block.timestamp),
            uint64(block.timestamp),
            1,
            1,
            bytes32(0)
        );
    }

    function initial() internal returns (L.Result memory r, bytes memory outcomes) {
        r = result();
        outcomes = hex"0001012710";
        vm.prank(PUBLISHER);
        learning.publish(r, outcomes, 2);
    }

    function testDeployedRuntimeEvidenceAndConstructorPins() public {
        require(learning.communityId() == communityId && address(learning.directory()) == address(directory));
        require(learning.directoryRuntimeHash() == address(directory).codehash && learning.VERSION() == 5);
        require(learning.isAdmitted());
        emit RuntimeEvidence(
            "LearningResultsV5",
            address(learning).code,
            abi.encode(address(directory), address(directory).codehash, communityId)
        );
    }

    function testUnadmittedBeforeRev2RevertsEveryMutationThenWorksAfterAdmission() public {
        setUpBaseUnregistered();
        require(!learning.isAdmitted());
        L.Result memory r = result();
        _expectAllMutationsRevertInvalidSource(r, 1);

        registerRev1(PUBLISHER);
        require(!learning.isAdmitted());
        _expectAllMutationsRevertInvalidSource(r, 1);

        admitRev2(PUBLISHER, address(learning));
        require(learning.isAdmitted());
        vm.prank(OWNER);
        learning.setGrader(PUBLISHER, 1, true, 2);
        uint64 nextPeriod = learning.periodOf(uint64(block.timestamp)) + 2;
        vm.prank(OWNER);
        learning.activatePolicy(1, keccak256("qual-v5"), URI, nextPeriod, 2);
        vm.prank(OWNER);
        learning.setEligibility(learner, true, uint64(block.timestamp), keccak256("ok"), 2);
        vm.prank(PUBLISHER);
        learning.publish(r, hex"0001012710", 2);
        require(learning.commitments(r.sessionId) == learning.commitmentOf(r, hex"0001012710"));
    }

    function _expectAllMutationsRevertInvalidSource(L.Result memory r, uint64 rev) private {
        uint64 nextPeriod = learning.periodOf(uint64(block.timestamp)) + 2;
        vm.prank(OWNER);
        vm.expectRevert(L.InvalidSource.selector);
        learning.setGrader(PUBLISHER, 1, true, rev);

        vm.prank(OWNER);
        vm.expectRevert(L.InvalidSource.selector);
        learning.activatePolicy(1, keccak256("qual"), URI, nextPeriod, rev);

        vm.prank(OWNER);
        vm.expectRevert(L.InvalidSource.selector);
        learning.setEligibility(learner, true, uint64(block.timestamp), keccak256("ok"), rev);

        vm.prank(PUBLISHER);
        vm.expectRevert(L.InvalidSource.selector);
        learning.publish(r, hex"0001012710", rev);

        vm.prank(PUBLISHER);
        vm.expectRevert(L.InvalidSource.selector);
        learning.correct(r, hex"0001012710", hex"0001011388", 1, bytes32(0), rev);

        vm.prank(PUBLISHER);
        vm.expectRevert(L.InvalidSource.selector);
        learning.invalidate(r, hex"0001012710", keccak256("bad"), rev);
    }

    function testReplacementBlocksFurtherWritesAndFlipsIsAdmittedFalse() public {
        (L.Result memory r, bytes memory old) = initial();
        admitRev2(PUBLISHER, address(0));
        require(!learning.isAdmitted());
        _expectAllMutationsRevertInvalidSource(r, 3);
        require(learning.commitments(r.sessionId) == learning.commitmentOf(r, old));
    }

    function testDirectoryCodeReplacementBlocksWritesAndFlipsIsAdmittedFalse() public {
        (L.Result memory r,) = initial();
        vm.etch(address(directory), hex"00");
        require(!learning.isAdmitted());
        _expectAllMutationsRevertInvalidSource(r, 2);
    }

    function testPublishChecksCoverageAndRecordsCommitmentWithNoLearnerSignature() public {
        L.Result memory r = result();
        vm.prank(PUBLISHER);
        vm.expectRevert(bytes("invalid_order"));
        learning.publish(r, hex"0002012710", 2);

        vm.prank(PUBLISHER);
        learning.publish(r, hex"0001012710", 2);
        require(learning.commitments(r.sessionId) == learning.commitmentOf(r, hex"0001012710"));
    }

    function testPublisherRotationRetainsOriginatingGraderAndRecordsExecutor() public {
        (L.Result memory r, bytes memory old) = initial();
        address b = address(0x222);
        admitRev2(b, address(learning));

        vm.prank(b);
        vm.expectRevert(bytes("not_publisher_grader"));
        learning.correct(r, old, hex"0001011388", 1, bytes32(0), 3);

        vm.prank(OWNER);
        learning.setGrader(b, 1, true, 3);

        vm.prank(PUBLISHER);
        vm.expectRevert(bytes("not_publisher_grader"));
        learning.correct(r, old, hex"0001011388", 1, bytes32(0), 3);

        vm.prank(b);
        vm.expectRevert(L.StaleRevision.selector);
        learning.correct(r, old, hex"0001011388", 1, bytes32(0), 2);

        bytes32 priorCommitment = learning.commitments(r.sessionId);
        L.Result memory expectedNext = result();
        expectedNext.revision = 2;
        expectedNext.supersedes = priorCommitment;
        expectedNext.status = 1;

        vm.recordLogs();
        vm.prank(b);
        learning.correct(r, old, hex"0001011388", 1, bytes32(0), 3);
        V5Vm.Log[] memory logs = vm.getRecordedLogs();
        require(logs.length == 2);
        (L.Result memory emitted, bytes memory outcomes, bytes32 commitment, address publisher, uint64 revision) =
            abi.decode(logs[0].data, (L.Result, bytes, bytes32, address, uint64));
        require(emitted.grader == PUBLISHER && publisher == b && revision == 3);
        require(commitment == learning.commitmentOf(emitted, outcomes));
        require(keccak256(abi.encode(emitted)) == keccak256(abi.encode(expectedNext)));

        L.Result memory altered = result();
        altered.revision = 2;
        altered.supersedes = priorCommitment;
        altered.status = 1;
        altered.grader = b;
        vm.prank(b);
        vm.expectRevert(bytes("stale_result"));
        learning.correct(altered, outcomes, old, 1, bytes32(0), 3);
    }

    function testInvalidationRequiresPublisherGraderAndNonzeroReason() public {
        (L.Result memory r, bytes memory old) = initial();
        bytes32 reason = bytes32(0x8fcfccf675b1f0bfd39dcbb13015052fe82bc51c003c165a410945c913dbb2be);
        vm.prank(OWNER);
        vm.expectRevert(bytes("not_publisher_grader"));
        learning.invalidate(r, old, reason, 2);

        vm.prank(PUBLISHER);
        vm.expectRevert(bytes("invalid_invalidation"));
        learning.invalidate(r, old, bytes32(0), 2);

        bytes32 priorCommitment = learning.commitmentOf(r, old);
        vm.prank(PUBLISHER);
        learning.invalidate(r, old, reason, 2);
        L.Result memory next = result();
        next.revision = 2;
        next.supersedes = priorCommitment;
        next.status = 5;
        require(learning.commitments(r.sessionId) == learning.commitmentOf(next, old));

        vm.prank(PUBLISHER);
        vm.expectRevert(bytes("invalid_invalidation"));
        learning.invalidate(next, old, reason, 2);
    }

    function testStudyCoveragePublishesWithNoLearnerSignature() public {
        L.Result memory r = result();
        r.activity = 2;
        r.linesTotal = 4;
        r.exercisesHash = keccak256(hex"0001000200030004");
        bytes memory outcomes = hex"000101000202000301000402";
        vm.prank(PUBLISHER);
        learning.publish(r, outcomes, 2);
        require(learning.commitments(r.sessionId) == learning.commitmentOf(r, outcomes));
    }
}
