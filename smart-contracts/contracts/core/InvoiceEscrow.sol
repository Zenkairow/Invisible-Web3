// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

/**
 * @title InvoiceEscrow
 * @notice Dual-rail USDC freelancer escrow supporting direct wallet funding and
 *         vault-backed INR/UPI auto-settlement, dispute locks, auto-release deadlines,
 *         capped protocol fees, and reentrancy-safe pull-payment claims.
 */
contract InvoiceEscrow is AccessControl, ReentrancyGuard, Pausable {
    using SafeERC20 for IERC20;

    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");
    bytes32 public constant VAULT_ROLE = keccak256("VAULT_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    uint16 public constant MAX_FEE_BPS = 500; // 5.00% hard protocol ceiling
    uint16 public constant BPS_DENOMINATOR = 10_000;

    enum InvoiceStatus {
        NONE,
        FUNDED,
        DELIVERED,
        DISPUTED,
        RELEASED,
        REFUNDED
    }

    struct EscrowRecord {
        uint256 amount;
        uint256 feeAmount;
        address payer;         // Actual refund destination on chain (wallet or vault)
        address payerRef;      // Logical client reference
        address payee;         // Freelancer smart wallet
        uint64 fundedAt;
        uint64 autoReleaseAt;  // 0 = manual/operator release only
        InvoiceStatus status;
    }

    IERC20 public immutable usdc;
    address public feeRecipient;
    uint16 public protocolFeeBps;

    mapping(bytes32 => EscrowRecord) public escrows;
    mapping(address => uint256) public claimableBalance;
    uint256 public totalClaimable;

    event InvoiceFunded(
        bytes32 indexed invoiceId,
        address indexed payer,
        address indexed payee,
        uint256 amount,
        uint256 feeAmount,
        uint64 autoReleaseAt,
        bool viaVault
    );
    event InvoiceDelivered(bytes32 indexed invoiceId, address indexed by);
    event InvoiceDisputed(bytes32 indexed invoiceId, address indexed by, bytes32 reasonHash);
    event InvoiceReleased(
        bytes32 indexed invoiceId,
        address indexed payee,
        uint256 netAmount,
        uint256 feeAmount
    );
    event InvoiceRefunded(bytes32 indexed invoiceId, address indexed refundedTo, uint256 amount);
    event BalanceClaimed(address indexed account, uint256 amount);
    event FeeConfigUpdated(address indexed feeRecipient, uint16 feeBps);

    error ZeroAddress();
    error InvalidAmount();
    error FeeTooHigh(uint16 feeBps, uint16 maxBps);
    error InvoiceAlreadyExists(bytes32 invoiceId);
    error InvoiceNotFound(bytes32 invoiceId);
    error InvalidStatus(InvoiceStatus current, InvoiceStatus expected);
    error NotAuthorized();
    error AutoReleaseNotReached(uint64 releaseAt);
    error NothingToClaim();

    constructor(
        address _usdc,
        address admin,
        address operator,
        address pauser,
        address _feeRecipient,
        uint16 _protocolFeeBps
    ) {
        if (
            _usdc == address(0) ||
            admin == address(0) ||
            operator == address(0) ||
            pauser == address(0) ||
            _feeRecipient == address(0)
        ) {
            revert ZeroAddress();
        }
        if (_protocolFeeBps > MAX_FEE_BPS) {
            revert FeeTooHigh(_protocolFeeBps, MAX_FEE_BPS);
        }
        usdc = IERC20(_usdc);
        feeRecipient = _feeRecipient;
        protocolFeeBps = _protocolFeeBps;

        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(OPERATOR_ROLE, operator);
        _grantRole(PAUSER_ROLE, pauser);
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    function setFeeConfig(address _feeRecipient, uint16 _feeBps)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
    {
        if (_feeRecipient == address(0)) revert ZeroAddress();
        if (_feeBps > MAX_FEE_BPS) revert FeeTooHigh(_feeBps, MAX_FEE_BPS);
        feeRecipient = _feeRecipient;
        protocolFeeBps = _feeBps;
        emit FeeConfigUpdated(_feeRecipient, _feeBps);
    }

    /**
     * @notice Direct wallet funding (client pays USDC from browser wallet or Smart Account).
     */
    function fundInvoice(
        bytes32 invoiceId,
        address payee,
        uint256 amount,
        uint64 autoReleaseAt
    ) external nonReentrant whenNotPaused {
        _createEscrow(invoiceId, msg.sender, msg.sender, payee, amount, autoReleaseAt, false);
    }

    /**
     * @notice Vault-backed funding after automated INR/UPI collect webhook settles.
     */
    function fundInvoiceFromVault(
        bytes32 invoiceId,
        address payerRef,
        address payee,
        uint256 amount,
        uint64 autoReleaseAt
    ) external onlyRole(VAULT_ROLE) nonReentrant whenNotPaused {
        _createEscrow(invoiceId, msg.sender, payerRef, payee, amount, autoReleaseAt, true);
    }

    function markDelivered(bytes32 invoiceId) external whenNotPaused {
        EscrowRecord storage rec = escrows[invoiceId];
        if (rec.status == InvoiceStatus.NONE) revert InvoiceNotFound(invoiceId);
        if (rec.status != InvoiceStatus.FUNDED) {
            revert InvalidStatus(rec.status, InvoiceStatus.FUNDED);
        }
        if (msg.sender != rec.payee && !hasRole(OPERATOR_ROLE, msg.sender)) {
            revert NotAuthorized();
        }
        rec.status = InvoiceStatus.DELIVERED;
        emit InvoiceDelivered(invoiceId, msg.sender);
    }

    function disputeInvoice(bytes32 invoiceId, bytes32 reasonHash) external whenNotPaused {
        EscrowRecord storage rec = escrows[invoiceId];
        if (rec.status == InvoiceStatus.NONE) revert InvoiceNotFound(invoiceId);
        if (rec.status != InvoiceStatus.FUNDED && rec.status != InvoiceStatus.DELIVERED) {
            revert InvalidStatus(rec.status, InvoiceStatus.FUNDED);
        }
        if (
            msg.sender != rec.payer &&
            msg.sender != rec.payerRef &&
            msg.sender != rec.payee &&
            !hasRole(OPERATOR_ROLE, msg.sender)
        ) {
            revert NotAuthorized();
        }
        rec.status = InvoiceStatus.DISPUTED;
        emit InvoiceDisputed(invoiceId, msg.sender, reasonHash);
    }

    /**
     * @notice Releases escrowed funds to payee & feeRecipient using pull-payment credits.
     *         Callable by payer, operator, or anyone after autoReleaseAt (unless disputed).
     */
    function releaseInvoice(bytes32 invoiceId) external nonReentrant whenNotPaused {
        EscrowRecord storage rec = escrows[invoiceId];
        if (rec.status == InvoiceStatus.NONE) revert InvoiceNotFound(invoiceId);
        if (rec.status == InvoiceStatus.DISPUTED) {
            if (!hasRole(OPERATOR_ROLE, msg.sender)) revert NotAuthorized();
        } else if (rec.status != InvoiceStatus.FUNDED && rec.status != InvoiceStatus.DELIVERED) {
            revert InvalidStatus(rec.status, InvoiceStatus.FUNDED);
        } else {
            bool authorized =
                msg.sender == rec.payer ||
                msg.sender == rec.payerRef ||
                hasRole(OPERATOR_ROLE, msg.sender);
            if (!authorized) {
                if (rec.autoReleaseAt == 0 || block.timestamp < rec.autoReleaseAt) {
                    revert AutoReleaseNotReached(rec.autoReleaseAt);
                }
            }
        }

        rec.status = InvoiceStatus.RELEASED;
        uint256 netAmount = rec.amount - rec.feeAmount;

        claimableBalance[rec.payee] += netAmount;
        if (rec.feeAmount > 0) {
            claimableBalance[feeRecipient] += rec.feeAmount;
        }
        totalClaimable += rec.amount;

        emit InvoiceReleased(invoiceId, rec.payee, netAmount, rec.feeAmount);
    }

    /**
     * @notice Refunds escrow back to original funding address via pull-payment credit.
     */
    function refundInvoice(bytes32 invoiceId)
        external
        onlyRole(OPERATOR_ROLE)
        nonReentrant
        whenNotPaused
    {
        EscrowRecord storage rec = escrows[invoiceId];
        if (rec.status == InvoiceStatus.NONE) revert InvoiceNotFound(invoiceId);
        if (
            rec.status != InvoiceStatus.FUNDED &&
            rec.status != InvoiceStatus.DELIVERED &&
            rec.status != InvoiceStatus.DISPUTED
        ) {
            revert InvalidStatus(rec.status, InvoiceStatus.FUNDED);
        }

        rec.status = InvoiceStatus.REFUNDED;
        claimableBalance[rec.payer] += rec.amount;
        totalClaimable += rec.amount;

        emit InvoiceRefunded(invoiceId, rec.payer, rec.amount);
    }

    /**
     * @notice Reentrancy-safe pull withdrawal for payees, refunded payers, and fee recipient.
     */
    function claim() external nonReentrant {
        uint256 amount = claimableBalance[msg.sender];
        if (amount == 0) revert NothingToClaim();

        claimableBalance[msg.sender] = 0;
        totalClaimable -= amount;

        usdc.safeTransfer(msg.sender, amount);
        emit BalanceClaimed(msg.sender, amount);
    }

    function claimFor(address account) external nonReentrant {
        uint256 amount = claimableBalance[account];
        if (amount == 0) revert NothingToClaim();

        claimableBalance[account] = 0;
        totalClaimable -= amount;

        usdc.safeTransfer(account, amount);
        emit BalanceClaimed(account, amount);
    }

    function _createEscrow(
        bytes32 invoiceId,
        address payer,
        address payerRef,
        address payee,
        uint256 amount,
        uint64 autoReleaseAt,
        bool viaVault
    ) internal {
        if (escrows[invoiceId].status != InvoiceStatus.NONE) {
            revert InvoiceAlreadyExists(invoiceId);
        }
        if (payee == address(0)) revert ZeroAddress();
        if (amount == 0) revert InvalidAmount();

        uint256 feeAmount = (amount * protocolFeeBps) / BPS_DENOMINATOR;

        escrows[invoiceId] = EscrowRecord({
            amount: amount,
            feeAmount: feeAmount,
            payer: payer,
            payerRef: payerRef,
            payee: payee,
            fundedAt: uint64(block.timestamp),
            autoReleaseAt: autoReleaseAt,
            status: InvoiceStatus.FUNDED
        });

        usdc.safeTransferFrom(payer, address(this), amount);
        emit InvoiceFunded(invoiceId, payer, payee, amount, feeAmount, autoReleaseAt, viaVault);
    }
}
