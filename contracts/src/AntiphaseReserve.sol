// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {FHE, euint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {IERC7984ERC20Wrapper} from "@openzeppelin/confidential-contracts/interfaces/IERC7984ERC20Wrapper.sol";

interface IAntiphaseVaultState {
    function decryptingEpochCount() external view returns (uint256);
    function hasActiveOpenSubmissions() external view returns (bool);
}

/// @title AntiphaseReserve
/// @notice Backstop liquidity pool that ONLY settles post-netting epoch residuals from its bound AntiphaseVault.
/// @dev Hardened security invariants (v2.1):
///      1. Bind-once vault: `bindVault` succeeds exactly once; owner can never redirect reserve settlement to a rogue vault.
///      2. Strictly positive reciprocal settlement amounts + plaintext lower-bound solvency accounting (`availableUsdc`, `availableWbnb`).
///      3. Ownable2Step + >=24h timelocked reserve withdrawal queue blocked during both Decrypting epochs and Open epochs with live submissions.
contract AntiphaseReserve is ZamaMultiChainConfig, Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint48 public constant MIN_WITHDRAW_DELAY = 24 hours;

    struct PendingWithdraw {
        address to;
        uint64 usdcAmount;
        uint64 wbnbAmount;
        uint48 executeAfter;
        bool active;
    }

    IERC7984ERC20Wrapper public immutable cUSDC;
    IERC7984ERC20Wrapper public immutable cWBNB;
    IERC20 public immutable underlyingUSDC;
    IERC20 public immutable underlyingWBNB;
    uint256 public immutable usdcRate;
    uint256 public immutable wbnbRate;
    uint48 public immutable withdrawDelay;

    address public vault;
    PendingWithdraw public pendingWithdraw;

    /// @notice Plaintext lower-bound of confidential cUSDC & cWBNB liquidity held by the reserve (6 decimals).
    uint64 public availableUsdc;
    uint64 public availableWbnb;

    /// @notice Aggregate post-netting telemetry (zero exposure to internal CoW-cancelled volume).
    uint256 public settledResidualEpochs;
    uint256 public cumulativeUsdcSupplied;
    uint256 public cumulativeWbnbSupplied;

    error OnlyVault();
    error InvalidAddress();
    error InvalidAmount();
    error InvalidWithdrawDelay(uint48 provided, uint48 minAllowed);
    error VaultAlreadyBound(address existingVault);
    error InsufficientReserveWbnb(uint64 required, uint64 available);
    error InsufficientReserveUsdc(uint64 required, uint64 available);
    error WithdrawNotQueued();
    error WithdrawTimelockActive(uint48 executeAfter);
    error WithdrawBlockedDuringDecrypting(uint256 activeDecryptingEpochs);
    error WithdrawBlockedDuringOpenEpoch();

    event VaultBound(address indexed vault);
    event ReserveSeeded(address indexed provider, uint64 usdcAdded, uint64 wbnbAdded);
    event ResidualSettled(bool indexed isNetBuy, uint64 inAmount, uint64 outAmount, bytes32 outHandle);
    event ReserveWithdrawQueued(address indexed to, uint64 usdcAmount, uint64 wbnbAmount, uint48 executeAfter);
    event ReserveWithdrawCancelled();
    event ReserveWithdrawn(address indexed to, uint64 usdcAmount, uint64 wbnbAmount);

    modifier onlyVault() {
        if (msg.sender != vault) revert OnlyVault();
        _;
    }

    constructor(address cUSDC_, address cWBNB_, uint48 withdrawDelay_) Ownable(msg.sender) {
        if (cUSDC_ == address(0) || cWBNB_ == address(0)) revert InvalidAddress();
        if (withdrawDelay_ < MIN_WITHDRAW_DELAY) revert InvalidWithdrawDelay(withdrawDelay_, MIN_WITHDRAW_DELAY);
        cUSDC = IERC7984ERC20Wrapper(cUSDC_);
        cWBNB = IERC7984ERC20Wrapper(cWBNB_);
        underlyingUSDC = IERC20(cUSDC.underlying());
        underlyingWBNB = IERC20(cWBNB.underlying());
        usdcRate = cUSDC.rate();
        wbnbRate = cWBNB.rate();
        withdrawDelay = withdrawDelay_;
    }

    /// @notice Permanently binds the sole AntiphaseVault allowed to settle post-netting residuals.
    function bindVault(address vault_) external onlyOwner {
        if (vault_ == address(0)) revert InvalidAddress();
        if (vault != address(0)) revert VaultAlreadyBound(vault);
        vault = vault_;
        emit VaultBound(vault_);
    }

    /// @notice Deposits underlying USDC and/or WBNB, wraps into ERC-7984, and credits plaintext reserve accounting.
    function seedLiquidity(uint256 usdcRawAmount, uint256 wbnbRawAmount) external nonReentrant {
        if (usdcRawAmount == 0 && wbnbRawAmount == 0) revert InvalidAmount();

        uint64 usdcAdded;
        uint64 wbnbAdded;

        if (usdcRawAmount > 0) {
            uint256 aligned = usdcRawAmount - (usdcRawAmount % usdcRate);
            if (aligned == 0) revert InvalidAmount();
            underlyingUSDC.safeTransferFrom(msg.sender, address(this), aligned);
            underlyingUSDC.forceApprove(address(cUSDC), aligned);
            cUSDC.wrap(address(this), aligned);
            usdcAdded = uint64(aligned / usdcRate);
            availableUsdc += usdcAdded;
        }

        if (wbnbRawAmount > 0) {
            uint256 aligned = wbnbRawAmount - (wbnbRawAmount % wbnbRate);
            if (aligned == 0) revert InvalidAmount();
            underlyingWBNB.safeTransferFrom(msg.sender, address(this), aligned);
            underlyingWBNB.forceApprove(address(cWBNB), aligned);
            cWBNB.wrap(address(this), aligned);
            wbnbAdded = uint64(aligned / wbnbRate);
            availableWbnb += wbnbAdded;
        }

        emit ReserveSeeded(msg.sender, usdcAdded, wbnbAdded);
    }

    /// @notice Called by the bound AntiphaseVault after transferring `usdcReceived` cUSDC into Reserve on net-BUY.
    function settleNetBuy(uint64 usdcReceived, uint64 wbnbToVault) external onlyVault nonReentrant returns (euint64 sentWbnb) {
        if (usdcReceived == 0 || wbnbToVault == 0) revert InvalidAmount();
        if (availableWbnb < wbnbToVault) revert InsufficientReserveWbnb(wbnbToVault, availableWbnb);

        availableWbnb -= wbnbToVault;
        availableUsdc += usdcReceived;
        settledResidualEpochs += 1;
        cumulativeWbnbSupplied += wbnbToVault;

        euint64 encOut = FHE.asEuint64(wbnbToVault);
        FHE.allowTransient(encOut, address(cWBNB));
        // Solvency is enforced by plaintext lower-bound `availableWbnb` and immutable bind-once vault accounting;
        // ERC-7984 always returns a fresh ciphertext handle (encrypting 0 only on shortfall).
        sentWbnb = IERC7984(address(cWBNB)).confidentialTransfer(vault, encOut);
        FHE.allow(sentWbnb, vault);

        emit ResidualSettled(true, usdcReceived, wbnbToVault, euint64.unwrap(sentWbnb));
    }

    /// @notice Called by the bound AntiphaseVault after transferring `wbnbReceived` cWBNB into Reserve on net-SELL.
    function settleNetSell(uint64 wbnbReceived, uint64 usdcToVault) external onlyVault nonReentrant returns (euint64 sentUsdc) {
        if (wbnbReceived == 0 || usdcToVault == 0) revert InvalidAmount();
        if (availableUsdc < usdcToVault) revert InsufficientReserveUsdc(usdcToVault, availableUsdc);

        availableUsdc -= usdcToVault;
        availableWbnb += wbnbReceived;
        settledResidualEpochs += 1;
        cumulativeUsdcSupplied += usdcToVault;

        euint64 encOut = FHE.asEuint64(usdcToVault);
        FHE.allowTransient(encOut, address(cUSDC));
        sentUsdc = IERC7984(address(cUSDC)).confidentialTransfer(vault, encOut);
        FHE.allow(sentUsdc, vault);

        emit ResidualSettled(false, wbnbReceived, usdcToVault, euint64.unwrap(sentUsdc));
    }

    /// @notice Queues a timelocked reserve inventory withdrawal (replaces instant owner drain).
    function queueWithdrawReserve(address to, uint64 usdcAmount, uint64 wbnbAmount) external onlyOwner {
        if (to == address(0)) revert InvalidAddress();
        if (usdcAmount == 0 && wbnbAmount == 0) revert InvalidAmount();
        if (usdcAmount > availableUsdc) revert InsufficientReserveUsdc(usdcAmount, availableUsdc);
        if (wbnbAmount > availableWbnb) revert InsufficientReserveWbnb(wbnbAmount, availableWbnb);

        uint48 executeAfter = uint48(block.timestamp) + withdrawDelay;
        pendingWithdraw = PendingWithdraw({
            to: to,
            usdcAmount: usdcAmount,
            wbnbAmount: wbnbAmount,
            executeAfter: executeAfter,
            active: true
        });
        emit ReserveWithdrawQueued(to, usdcAmount, wbnbAmount, executeAfter);
    }

    /// @notice Cancels an active pending reserve withdrawal.
    function cancelWithdrawReserve() external onlyOwner {
        if (!pendingWithdraw.active) revert WithdrawNotQueued();
        delete pendingWithdraw;
        emit ReserveWithdrawCancelled();
    }

    /// @notice Executes a queued reserve withdrawal after `withdrawDelay` when no epoch is Decrypting or Open with live submissions.
    function executeWithdrawReserve() external onlyOwner nonReentrant {
        PendingWithdraw memory pw = pendingWithdraw;
        if (!pw.active) revert WithdrawNotQueued();
        if (block.timestamp < pw.executeAfter) revert WithdrawTimelockActive(pw.executeAfter);

        if (vault != address(0)) {
            uint256 activeDecrypting = IAntiphaseVaultState(vault).decryptingEpochCount();
            if (activeDecrypting > 0) revert WithdrawBlockedDuringDecrypting(activeDecrypting);
            if (IAntiphaseVaultState(vault).hasActiveOpenSubmissions()) revert WithdrawBlockedDuringOpenEpoch();
        }

        if (pw.usdcAmount > availableUsdc) revert InsufficientReserveUsdc(pw.usdcAmount, availableUsdc);
        if (pw.wbnbAmount > availableWbnb) revert InsufficientReserveWbnb(pw.wbnbAmount, availableWbnb);

        delete pendingWithdraw;

        if (pw.usdcAmount > 0) {
            availableUsdc -= pw.usdcAmount;
            euint64 encUsdc = FHE.asEuint64(pw.usdcAmount);
            FHE.allowTransient(encUsdc, address(cUSDC));
            IERC7984(address(cUSDC)).confidentialTransfer(pw.to, encUsdc);
        }

        if (pw.wbnbAmount > 0) {
            availableWbnb -= pw.wbnbAmount;
            euint64 encWbnb = FHE.asEuint64(pw.wbnbAmount);
            FHE.allowTransient(encWbnb, address(cWBNB));
            IERC7984(address(cWBNB)).confidentialTransfer(pw.to, encWbnb);
        }

        emit ReserveWithdrawn(pw.to, pw.usdcAmount, pw.wbnbAmount);
    }
}
