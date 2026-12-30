// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {IEntryPoint} from "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {InvisibleAccount} from "./InvisibleAccount.sol";

/**
 * @title InvisibleAccountFactory
 * @notice Deterministic CREATE2 factory for InvisibleAccount ERC1967 proxies.
 *         Salt is strictly derived from keccak256(abi.encode(owner, userSalt)),
 *         eliminating v1's non-deterministic AA40 address mismatch collisions.
 */
contract InvisibleAccountFactory {
    InvisibleAccount public immutable accountImplementation;
    address public immutable usdcToken;

    event AccountDeployed(address indexed account, address indexed owner, bytes32 indexed salt);

    error ZeroAddress();

    constructor(IEntryPoint _entryPoint, address _usdcToken) {
        if (address(_entryPoint) == address(0) || _usdcToken == address(0)) {
            revert ZeroAddress();
        }
        usdcToken = _usdcToken;
        accountImplementation = new InvisibleAccount(_entryPoint);
    }

    function computeSalt(address owner, bytes32 userSalt) public pure returns (bytes32) {
        return keccak256(abi.encode(owner, userSalt));
    }

    function createAccount(address owner, bytes32 userSalt) public returns (InvisibleAccount ret) {
        address addr = getAddress(owner, userSalt);
        uint256 codeSize = addr.code.length;
        if (codeSize > 0) {
            return InvisibleAccount(payable(addr));
        }
        bytes32 derivedSalt = computeSalt(owner, userSalt);
        ret = InvisibleAccount(
            payable(
                new ERC1967Proxy{salt: derivedSalt}(
                    address(accountImplementation),
                    abi.encodeCall(InvisibleAccount.initialize, (owner, usdcToken))
                )
            )
        );
        emit AccountDeployed(address(ret), owner, derivedSalt);
    }

    function predictAddress(address owner, bytes32 userSalt) public view returns (address) {
        return getAddress(owner, userSalt);
    }

    function getAddress(address owner, bytes32 userSalt) public view returns (address) {
        bytes32 derivedSalt = computeSalt(owner, userSalt);
        return Create2.computeAddress(
            derivedSalt,
            keccak256(
                abi.encodePacked(
                    type(ERC1967Proxy).creationCode,
                    abi.encode(
                        address(accountImplementation),
                        abi.encodeCall(InvisibleAccount.initialize, (owner, usdcToken))
                    )
                )
            )
        );
    }
}
