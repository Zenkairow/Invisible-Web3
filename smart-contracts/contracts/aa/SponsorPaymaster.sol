// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {BasePaymaster} from "@account-abstraction/contracts/core/BasePaymaster.sol";
import {IEntryPoint} from "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "@account-abstraction/contracts/interfaces/PackedUserOperation.sol";
import {SIG_VALIDATION_FAILED, _packValidationData} from "@account-abstraction/contracts/core/Helpers.sol";

/**
 * @title SponsorPaymaster
 * @notice ERC-4337 v0.7 verifying paymaster with:
 *         - ChainId & contract-bound hash (prevents cross-chain replay)
 *         - validUntil & validAfter time-bounded sponsorship signatures
 *         - Per-operation maxCostWei ceiling
 *         - Pausable emergency kill switch
 *         - On-chain UserOpSponsored telemetry emitted from _postOp for X-Ray economics!
 *
 * paymasterAndData layout (after BasePaymaster 52-byte header):
 *   [52..116]  validUntil (uint48), validAfter (uint48), maxCostWei (uint128), gasTier (uint8), intentIdHash (bytes32) — abi.encoded (160 bytes)
 *   [212..]    verifyingSigner ECDSA signature (65 bytes)
 */
contract SponsorPaymaster is BasePaymaster, Pausable {
    using ECDSA for bytes32;
    using MessageHashUtils for bytes32;

    uint256 private constant PAYMASTER_CONFIG_LEN = 160; // 5 * 32-byte ABI words

    address public verifyingSigner;
    address public pauser;
    uint256 public totalSponsoredOps;
    uint256 public totalGasSponsoredWei;

    event VerifyingSignerUpdated(address indexed oldSigner, address indexed newSigner);
    event PauserUpdated(address indexed oldPauser, address indexed newPauser);
    event UserOpSponsored(
        address indexed sender,
        bytes32 indexed intentIdHash,
        uint8 gasTier,
        uint256 actualGasCost,
        uint256 actualUserOpFeePerGas,
        PostOpMode mode
    );

    error ZeroAddress();
    error NotPauser();
    error InvalidPaymasterData();
    error MaxCostExceeded(uint256 maxCost, uint256 allowedMaxCost);
    error SponsorshipPaused();

    constructor(
        IEntryPoint _entryPoint,
        address _verifyingSigner,
        address _pauser
    ) BasePaymaster(_entryPoint) {
        if (_verifyingSigner == address(0) || _pauser == address(0)) revert ZeroAddress();
        verifyingSigner = _verifyingSigner;
        pauser = _pauser;
    }

    function pause() external {
        if (msg.sender != pauser && msg.sender != owner()) revert NotPauser();
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    function setVerifyingSigner(address newSigner) external onlyOwner {
        if (newSigner == address(0)) revert ZeroAddress();
        address old = verifyingSigner;
        verifyingSigner = newSigner;
        emit VerifyingSignerUpdated(old, newSigner);
    }

    function setPauser(address newPauser) external onlyOwner {
        if (newPauser == address(0)) revert ZeroAddress();
        address old = pauser;
        pauser = newPauser;
        emit PauserUpdated(old, newPauser);
    }

    /**
     * @notice Computes the exact sponsorship digest the backend verifyingSigner signs.
     */
    function getHash(
        PackedUserOperation calldata userOp,
        uint48 validUntil,
        uint48 validAfter,
        uint128 maxCostWei,
        uint8 gasTier,
        bytes32 intentIdHash
    ) public view returns (bytes32) {
        return keccak256(
            abi.encode(
                userOp.sender,
                userOp.nonce,
                keccak256(userOp.initCode),
                keccak256(userOp.callData),
                userOp.accountGasLimits,
                userOp.preVerificationGas,
                userOp.gasFees,
                block.chainid,
                address(this),
                validUntil,
                validAfter,
                maxCostWei,
                gasTier,
                intentIdHash
            )
        );
    }

    function _validatePaymasterUserOp(
        PackedUserOperation calldata userOp,
        bytes32 /*userOpHash*/,
        uint256 maxCost
    ) internal virtual override returns (bytes memory context, uint256 validationData) {
        if (paused()) revert SponsorshipPaused();

        bytes calldata data = userOp.paymasterAndData[PAYMASTER_DATA_OFFSET:];
        if (data.length < PAYMASTER_CONFIG_LEN + 65) revert InvalidPaymasterData();

        (
            uint48 validUntil,
            uint48 validAfter,
            uint128 maxCostWei,
            uint8 gasTier,
            bytes32 intentIdHash
        ) = abi.decode(data[:PAYMASTER_CONFIG_LEN], (uint48, uint48, uint128, uint8, bytes32));

        bytes calldata signature = data[PAYMASTER_CONFIG_LEN:];

        if (maxCostWei != 0 && maxCost > maxCostWei) {
            revert MaxCostExceeded(maxCost, maxCostWei);
        }

        bytes32 digest = getHash(userOp, validUntil, validAfter, maxCostWei, gasTier, intentIdHash);
        address recovered = digest.toEthSignedMessageHash().recover(signature);

        if (recovered != verifyingSigner) {
            return ("", _packValidationData(true, validUntil, validAfter));
        }

        context = abi.encode(userOp.sender, intentIdHash, gasTier);
        validationData = _packValidationData(false, validUntil, validAfter);
    }

    function _postOp(
        PostOpMode mode,
        bytes calldata context,
        uint256 actualGasCost,
        uint256 actualUserOpFeePerGas
    ) internal virtual override {
        (address sender, bytes32 intentIdHash, uint8 gasTier) =
            abi.decode(context, (address, bytes32, uint8));
        totalSponsoredOps += 1;
        totalGasSponsoredWei += actualGasCost;
        emit UserOpSponsored(
            sender,
            intentIdHash,
            gasTier,
            actualGasCost,
            actualUserOpFeePerGas,
            mode
        );
    }
}
