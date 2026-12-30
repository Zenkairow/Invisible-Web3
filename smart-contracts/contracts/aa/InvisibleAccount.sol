// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import {BaseAccount} from "@account-abstraction/contracts/core/BaseAccount.sol";
import {IEntryPoint} from "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "@account-abstraction/contracts/interfaces/PackedUserOperation.sol";
import {SIG_VALIDATION_FAILED, _packValidationData} from "@account-abstraction/contracts/core/Helpers.sol";
import {TokenCallbackHandler} from "@account-abstraction/contracts/samples/callback/TokenCallbackHandler.sol";

/**
 * @title InvisibleAccount
 * @notice ERC-4337 v0.7 Smart Account unifying human user wallets AND autonomous AI Agent
 *         session keys under one audited contract.
 * @dev Fixes v1 AIAgentWallet's critical flaws:
 *      - Decodes ERC-20 transfer/transferFrom/approve calldata to enforce maxPerTxUsdc
 *        AND rolling 24h dailyCapUsdc ON-CHAIN (not just native ETH `msg.value`!).
 *      - Enforces allowedTarget, allowedSelector, and validUntil per session key.
 *      - Enforces policy across BOTH execute() and executeBatch() (prevents batch bypass!).
 */
contract InvisibleAccount is BaseAccount, TokenCallbackHandler, UUPSUpgradeable, Initializable {
    using ECDSA for bytes32;
    using MessageHashUtils for bytes32;

    uint256 public constant WINDOW_DURATION = 24 hours;
    bytes4 private constant ERC20_TRANSFER_SELECTOR = bytes4(keccak256("transfer(address,uint256)"));
    bytes4 private constant ERC20_TRANSFER_FROM_SELECTOR = bytes4(keccak256("transferFrom(address,address,uint256)"));
    bytes4 private constant ERC20_APPROVE_SELECTOR = bytes4(keccak256("approve(address,uint256)"));

    struct SessionPolicy {
        bool active;
        uint48 validUntil;
        uint128 maxPerTxUsdc;   // 6 decimals
        uint128 dailyCapUsdc;   // 6 decimals
        uint128 spentInWindow;  // 6 decimals
        uint48 windowStart;
        address allowedTarget;  // address(0) = any target (still bound by token cap!)
        bytes4 allowedSelector; // bytes4(0) = any selector
    }

    IEntryPoint private immutable _entryPoint;
    address public owner;
    address public usdcToken;

    // Tracks which signer authorized the active UserOperation during validateUserOp -> execute.
    address private _activeUserOpSigner;

    mapping(address => SessionPolicy) public sessionKeys;

    event AccountInitialized(IEntryPoint indexed entryPoint, address indexed owner, address indexed usdcToken);
    event OwnerUpdated(address indexed oldOwner, address indexed newOwner);
    event SessionKeyConfigured(
        address indexed key,
        uint48 validUntil,
        uint128 maxPerTxUsdc,
        uint128 dailyCapUsdc,
        address allowedTarget,
        bytes4 allowedSelector
    );
    event SessionKeyRevoked(address indexed key);
    event SessionSpendRecorded(address indexed key, address indexed target, uint256 tokenAmount, uint256 windowTotal);

    error ZeroAddress();
    error NotOwner();
    error NotEntryPointOrOwner();
    error ArrayLengthMismatch();
    error SessionTargetNotAllowed(address target, address allowed);
    error SessionSelectorNotAllowed(bytes4 selector, bytes4 allowed);
    error SessionNativeValueNotAllowed();
    error SessionPerTxLimitExceeded(uint256 amount, uint128 maxPerTx);
    error SessionDailyCapExceeded(uint256 attemptedTotal, uint128 dailyCap);
    error SessionExpiredOrInactive();

    modifier onlyOwner() {
        if (msg.sender != owner && msg.sender != address(this)) revert NotOwner();
        _;
    }

    constructor(IEntryPoint anEntryPoint) {
        _entryPoint = anEntryPoint;
        _disableInitializers();
    }

    receive() external payable {}

    function entryPoint() public view virtual override returns (IEntryPoint) {
        return _entryPoint;
    }

    function initialize(address anOwner, address _usdcToken) public initializer {
        if (anOwner == address(0) || _usdcToken == address(0)) revert ZeroAddress();
        owner = anOwner;
        usdcToken = _usdcToken;
        emit AccountInitialized(_entryPoint, owner, usdcToken);
    }

    function updateOwner(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        address old = owner;
        owner = newOwner;
        emit OwnerUpdated(old, newOwner);
    }

    function setSessionKey(
        address key,
        uint48 validUntil,
        uint128 maxPerTxUsdc,
        uint128 dailyCapUsdc,
        address allowedTarget,
        bytes4 allowedSelector
    ) external onlyOwner {
        if (key == address(0)) revert ZeroAddress();
        sessionKeys[key] = SessionPolicy({
            active: true,
            validUntil: validUntil,
            maxPerTxUsdc: maxPerTxUsdc,
            dailyCapUsdc: dailyCapUsdc,
            spentInWindow: 0,
            windowStart: uint48(block.timestamp),
            allowedTarget: allowedTarget,
            allowedSelector: allowedSelector
        });
        emit SessionKeyConfigured(
            key,
            validUntil,
            maxPerTxUsdc,
            dailyCapUsdc,
            allowedTarget,
            allowedSelector
        );
    }

    function revokeSessionKey(address key) external onlyOwner {
        delete sessionKeys[key];
        emit SessionKeyRevoked(key);
    }

    function execute(address dest, uint256 value, bytes calldata func) external {
        _requireFromEntryPointOrOwner();
        _enforceActiveSessionIfNeeded(dest, value, func);
        _call(dest, value, func);
    }

    function executeBatch(
        address[] calldata dest,
        uint256[] calldata value,
        bytes[] calldata func
    ) external {
        _requireFromEntryPointOrOwner();
        if (dest.length != func.length || (value.length != 0 && value.length != dest.length)) {
            revert ArrayLengthMismatch();
        }
        for (uint256 i = 0; i < dest.length; i++) {
            uint256 callVal = value.length == 0 ? 0 : value[i];
            _enforceActiveSessionIfNeeded(dest[i], callVal, func[i]);
            _call(dest[i], callVal, func[i]);
        }
    }

    function _validateSignature(
        PackedUserOperation calldata userOp,
        bytes32 userOpHash
    ) internal virtual override returns (uint256 validationData) {
        bytes32 ethSignedHash = userOpHash.toEthSignedMessageHash();
        address signer = ethSignedHash.recover(userOp.signature);

        if (signer == owner) {
            _activeUserOpSigner = owner;
            return _packValidationData(false, 0, 0);
        }

        SessionPolicy storage policy = sessionKeys[signer];
        if (policy.active) {
            _activeUserOpSigner = signer;
            // Enforce expiry natively via EntryPoint validationData (validUntil)
            return _packValidationData(false, policy.validUntil, 0);
        }

        _activeUserOpSigner = address(0);
        return SIG_VALIDATION_FAILED;
    }

    function _enforceActiveSessionIfNeeded(
        address dest,
        uint256 value,
        bytes calldata func
    ) internal {
        // Direct calls from owner or EntryPoint ops signed by owner bypass session policies.
        if (msg.sender == owner || _activeUserOpSigner == owner) return;

        address key = _activeUserOpSigner;
        SessionPolicy storage policy = sessionKeys[key];
        if (!policy.active || (policy.validUntil != 0 && block.timestamp > policy.validUntil)) {
            revert SessionExpiredOrInactive();
        }
        if (value > 0) revert SessionNativeValueNotAllowed();
        if (policy.allowedTarget != address(0) && dest != policy.allowedTarget) {
            revert SessionTargetNotAllowed(dest, policy.allowedTarget);
        }

        bytes4 selector = func.length >= 4 ? bytes4(func[:4]) : bytes4(0);
        if (policy.allowedSelector != bytes4(0) && selector != policy.allowedSelector) {
            revert SessionSelectorNotAllowed(selector, policy.allowedSelector);
        }

        // Critical security check: decode ERC-20 amount on USDC transfer/transferFrom/approve calls!
        if (dest == usdcToken) {
            uint256 tokenAmount;
            bool hasTokenAmount = false;
            if (
                (selector == ERC20_TRANSFER_SELECTOR || selector == ERC20_APPROVE_SELECTOR) &&
                func.length >= 68
            ) {
                (, tokenAmount) = abi.decode(func[4:], (address, uint256));
                hasTokenAmount = true;
            } else if (selector == ERC20_TRANSFER_FROM_SELECTOR && func.length >= 100) {
                (, , tokenAmount) = abi.decode(func[4:], (address, address, uint256));
                hasTokenAmount = true;
            }

            if (hasTokenAmount) {
                if (tokenAmount > policy.maxPerTxUsdc) {
                    revert SessionPerTxLimitExceeded(tokenAmount, policy.maxPerTxUsdc);
                }
                if (block.timestamp >= uint256(policy.windowStart) + WINDOW_DURATION) {
                    policy.windowStart = uint48(block.timestamp);
                    policy.spentInWindow = 0;
                }
                uint256 nextSpent = uint256(policy.spentInWindow) + tokenAmount;
                if (nextSpent > policy.dailyCapUsdc) {
                    revert SessionDailyCapExceeded(nextSpent, policy.dailyCapUsdc);
                }
                policy.spentInWindow = uint128(nextSpent);
                emit SessionSpendRecorded(key, dest, tokenAmount, nextSpent);
            }
        }
    }

    function _requireFromEntryPointOrOwner() internal view {
        if (msg.sender != address(entryPoint()) && msg.sender != owner) {
            revert NotEntryPointOrOwner();
        }
    }

    function _call(address target, uint256 value, bytes memory data) internal {
        (bool success, bytes memory result) = target.call{value: value}(data);
        if (!success) {
            assembly {
                revert(add(result, 32), mload(result))
            }
        }
    }

    function _authorizeUpgrade(address newImplementation) internal view override onlyOwner {
        (newImplementation);
    }
}
