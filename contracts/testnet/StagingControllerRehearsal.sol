// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {StagingControllerAccount} from "./StagingControllerAccount.sol";

/// @notice Stands in for the two activation calls. Each accepts only the
/// controller as msg.sender, and the second needs the state the first wrote,
/// so they succeed together only as one ordered batch from the controller.
contract StagingControllerProbe {
    address public immutable controller;
    uint256 public step;

    error NotController();
    error OutOfOrder();

    constructor(address account) {
        controller = account;
    }

    function first() external {
        _advance(0);
    }

    function second() external {
        _advance(1);
    }

    function _advance(uint256 expected) private {
        if (msg.sender != controller) revert NotController();
        if (step != expected) revert OutOfOrder();
        step = expected + 1;
    }
}

/// @title Non-broadcast staging controller rehearsal
/// @notice Used only as the creation code of a single eth_call and never
/// deployed. Through the canonical CREATE2 factory it creates the reviewed
/// controller and a probe at addresses that do not depend on the call's
/// sender, asks the controller's ERC-1271 to accept the account signature and
/// refuse the raw key signature, relays one owner-signed two-call batch, and
/// replays it once. The constructor returns the observations instead of code.
contract StagingControllerRehearsal {
    struct Input {
        address factory;
        bytes controllerCreationCode;
        address owner;
        bytes32 salt;
        bytes32 digest;
        bytes accountSignature;
        bytes keySignature;
        uint256 deadline;
        bytes batchSignature;
    }

    struct Result {
        address controller;
        address probe;
        bytes32 controllerCodeHash;
        address owner;
        bytes4 accepted;
        bytes4 refused;
        uint256 step;
        uint256 nonce;
        bool replayed;
    }

    error ChainRefused();
    error FactoryUnavailable();
    error DeploymentFailed();

    constructor(Input memory input) {
        if (block.chainid != 6343 && block.chainid != 31337) revert ChainRefused();
        if (input.factory.code.length == 0) revert FactoryUnavailable();
        Result memory r;
        r.controller = _create2(
            input.factory, input.salt, abi.encodePacked(input.controllerCreationCode, abi.encode(input.owner))
        );
        r.probe = _create2(
            input.factory, input.salt, abi.encodePacked(type(StagingControllerProbe).creationCode, abi.encode(r.controller))
        );
        StagingControllerAccount controller = StagingControllerAccount(r.controller);
        r.controllerCodeHash = r.controller.codehash;
        r.owner = controller.owner();
        r.accepted = controller.isValidSignature(input.digest, input.accountSignature);
        r.refused = controller.isValidSignature(input.digest, input.keySignature);

        StagingControllerAccount.Call[] memory calls = new StagingControllerAccount.Call[](2);
        calls[0] = StagingControllerAccount.Call(r.probe, abi.encodeCall(StagingControllerProbe.first, ()));
        calls[1] = StagingControllerAccount.Call(r.probe, abi.encodeCall(StagingControllerProbe.second, ()));
        controller.executeBatch(calls, input.deadline, input.batchSignature);
        r.step = StagingControllerProbe(r.probe).step();
        r.nonce = controller.nonce();
        (r.replayed,) = r.controller.call(
            abi.encodeWithSelector(
                StagingControllerAccount.executeBatch.selector, calls, input.deadline, input.batchSignature
            )
        );

        bytes memory result = abi.encode(r);
        assembly {
            return(add(result, 32), mload(result))
        }
    }

    function _create2(address factory, bytes32 salt, bytes memory initCode) private returns (address deployed) {
        (bool ok, bytes memory created) = factory.call(abi.encodePacked(salt, initCode));
        if (!ok || created.length != 20) revert DeploymentFailed();
        deployed = address(bytes20(created));
        if (deployed.code.length == 0) revert DeploymentFailed();
    }
}
