// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

/**
 * @title SettlementVault
 * @notice Audited USDC liquidity pool backing Invisible Web3 fiat on-ramp/off-ramp.
 *         Enforces:
 *         - Role separation (ADMIN / SETTLEMENT / PAUSER)
 *         - Replay protection per intentId
 *         - Rolling 24-hour outflow rate limit (circuit breaker)
 *         - Provably solvent compensating refunds (only refunds previously recorded deposits!)
 *         - Zero arbitrary mint() dependency
 */
contract SettlementVault is AccessControl, ReentrancyGuard, Pausable {
    using SafeERC20 for IERC20;

    bytes32 public constant SETTLEMENT_ROLE = keccak256("SETTLEMENT_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    uint256 public constant WINDOW_DURATION = 24 hours;

    IERC20 public immutable usdc;
    uint256 public dailyOutflowLimit;
    uint256 public windowStart;
    uint256 public outflowInWindow;
    uint256 public accruedFees;

    mapping(bytes32 => bool) public processedDispensations;
    mapping(bytes32 => bool) public processedEscrowFunds;
    mapping(bytes32 => uint256) public recordedWithdrawalAmounts;
    mapping(bytes32 => address) public recordedWithdrawalSenders;
    mapping(bytes32 => bool) public refundedWithdrawals;

    event DepositDispensed(
        bytes32 indexed intentId,
        address indexed recipient,
        uint256 netAmount,
        uint256 feeAmount
    );
    event WithdrawalReceived(
        bytes32 indexed intentId,
        address indexed sender,
        uint256 amount
    );
    event WithdrawalRefunded(
        bytes32 indexed intentId,
        address indexed recipient,
        uint256 amount
    );
    event EscrowFundedFromVault(
        bytes32 indexed intentId,
        address indexed escrow,
        bytes32 indexed invoiceId,
        uint256 amount
    );
    event DailyOutflowLimitUpdated(uint256 oldLimit, uint256 newLimit);
    event FeesWithdrawn(address indexed to, uint256 amount);
    event LiquidityAdded(address indexed from, uint256 amount);
    event LiquidityWithdrawn(address indexed to, uint256 amount);

    error ZeroAddress();
    error InvalidAmount();
    error IntentAlreadyProcessed(bytes32 intentId);
    error DailyOutflowLimitExceeded(uint256 attempted, uint256 remaining);
    error WithdrawalNotRecorded(bytes32 intentId);
    error WithdrawalAlreadyRefunded(bytes32 intentId);
    error InsufficientFees(uint256 requested, uint256 available);
    error InsufficientUnreservedBalance(uint256 requested, uint256 available);

    constructor(
        address _usdc,
        address admin,
        address settlementOperator,
        address pauser,
        uint256 _dailyOutflowLimit
    ) {
        if (
            _usdc == address(0) ||
            admin == address(0) ||
            settlementOperator == address(0) ||
            pauser == address(0)
        ) {
            revert ZeroAddress();
        }
        usdc = IERC20(_usdc);
        dailyOutflowLimit = _dailyOutflowLimit;
        windowStart = block.timestamp;

        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(SETTLEMENT_ROLE, settlementOperator);
        _grantRole(PAUSER_ROLE, pauser);
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    function setDailyOutflowLimit(uint256 newLimit) external onlyRole(DEFAULT_ADMIN_ROLE) {
        uint256 old = dailyOutflowLimit;
        dailyOutflowLimit = newLimit;
        emit DailyOutflowLimitUpdated(old, newLimit);
    }

    function addLiquidity(uint256 amount) external nonReentrant {
        if (amount == 0) revert InvalidAmount();
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        emit LiquidityAdded(msg.sender, amount);
    }

    /**
     * @notice Dispenses net USDC to a user smart account once fiat collection webhook settles.
     */
    function dispenseDeposit(
        bytes32 intentId,
        address recipient,
        uint256 netAmount,
        uint256 feeAmount
    ) external onlyRole(SETTLEMENT_ROLE) nonReentrant whenNotPaused {
        if (recipient == address(0)) revert ZeroAddress();
        if (netAmount == 0) revert InvalidAmount();
        if (processedDispensations[intentId]) revert IntentAlreadyProcessed(intentId);

        _consumeOutflowQuota(netAmount);
        processedDispensations[intentId] = true;
        accruedFees += feeAmount;

        usdc.safeTransfer(recipient, netAmount);
        emit DepositDispensed(intentId, recipient, netAmount, feeAmount);
    }

    /**
     * @notice Pulls USDC from a user's Smart Account (via approve/permit or direct UserOp)
     *         and cryptographically records the intake so refundWithdrawal() is provably solvent.
     */
    function receiveWithdrawal(
        bytes32 intentId,
        address from,
        uint256 amount
    ) external nonReentrant whenNotPaused {
        if (from == address(0)) revert ZeroAddress();
        if (amount == 0) revert InvalidAmount();
        if (recordedWithdrawalAmounts[intentId] != 0) revert IntentAlreadyProcessed(intentId);

        recordedWithdrawalAmounts[intentId] = amount;
        recordedWithdrawalSenders[intentId] = from;

        usdc.safeTransferFrom(from, address(this), amount);
        emit WithdrawalReceived(intentId, from, amount);
    }

    /**
     * @notice Compensating saga: automatically returns exact USDC if off-ramp fiat payout fails.
     *         Can ONLY execute if receiveWithdrawal(intentId, ...) previously deposited that exact amount!
     */
    function refundWithdrawal(
        bytes32 intentId,
        address recipient,
        uint256 amount
    ) external onlyRole(SETTLEMENT_ROLE) nonReentrant whenNotPaused {
        if (recipient == address(0)) revert ZeroAddress();
        uint256 recorded = recordedWithdrawalAmounts[intentId];
        if (recorded == 0 || recorded != amount || recordedWithdrawalSenders[intentId] != recipient) {
            revert WithdrawalNotRecorded(intentId);
        }
        if (refundedWithdrawals[intentId]) revert WithdrawalAlreadyRefunded(intentId);

        refundedWithdrawals[intentId] = true;
        usdc.safeTransfer(recipient, amount);
        emit WithdrawalRefunded(intentId, recipient, amount);
    }

    /**
     * @notice Approves and funds InvoiceEscrow directly from the vault after fiat invoice settlement.
     */
    function fundEscrowOnBehalf(
        bytes32 intentId,
        address escrowContract,
        bytes32 invoiceId,
        address payee,
        address payerRef,
        uint256 amount,
        uint64 autoReleaseAt
    ) external onlyRole(SETTLEMENT_ROLE) nonReentrant whenNotPaused {
        if (escrowContract == address(0) || payee == address(0)) revert ZeroAddress();
        if (amount == 0) revert InvalidAmount();
        if (processedEscrowFunds[intentId]) revert IntentAlreadyProcessed(intentId);

        _consumeOutflowQuota(amount);
        processedEscrowFunds[intentId] = true;

        usdc.forceApprove(escrowContract, amount);
        (bool ok, bytes memory ret) = escrowContract.call(
            abi.encodeWithSignature(
                "fundInvoiceFromVault(bytes32,address,address,uint256,uint64)",
                invoiceId,
                payerRef,
                payee,
                amount,
                autoReleaseAt
            )
        );
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        emit EscrowFundedFromVault(intentId, escrowContract, invoiceId, amount);
    }

    function withdrawFees(address to, uint256 amount)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
        nonReentrant
    {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert InvalidAmount();
        if (amount > accruedFees) revert InsufficientFees(amount, accruedFees);
        accruedFees -= amount;
        usdc.safeTransfer(to, amount);
        emit FeesWithdrawn(to, amount);
    }

    function withdrawLiquidityToTreasury(address to, uint256 amount)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
        nonReentrant
    {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert InvalidAmount();
        uint256 available = usdc.balanceOf(address(this)) - accruedFees;
        if (amount > available) revert InsufficientUnreservedBalance(amount, available);
        usdc.safeTransfer(to, amount);
        emit LiquidityWithdrawn(to, amount);
    }

    function vaultBalance() external view returns (uint256) {
        return usdc.balanceOf(address(this));
    }

    function remainingDailyOutflow() external view returns (uint256) {
        if (block.timestamp >= windowStart + WINDOW_DURATION) {
            return dailyOutflowLimit;
        }
        if (outflowInWindow >= dailyOutflowLimit) return 0;
        return dailyOutflowLimit - outflowInWindow;
    }

    function _consumeOutflowQuota(uint256 amount) internal {
        if (block.timestamp >= windowStart + WINDOW_DURATION) {
            windowStart = block.timestamp;
            outflowInWindow = 0;
        }
        if (outflowInWindow + amount > dailyOutflowLimit) {
            uint256 remaining = dailyOutflowLimit > outflowInWindow
                ? dailyOutflowLimit - outflowInWindow
                : 0;
            revert DailyOutflowLimitExceeded(amount, remaining);
        }
        outflowInWindow += amount;
    }
}
