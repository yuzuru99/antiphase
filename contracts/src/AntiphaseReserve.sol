// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {FHE, euint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {IERC7984ERC20Wrapper} from "@openzeppelin/confidential-contracts/interfaces/IERC7984ERC20Wrapper.sol";

/// @title AntiphaseReserve
/// @notice Backstop liquidity pool that ONLY settles post-netting epoch residuals from AntiphaseVault.
/// @dev Tracks plaintext available inventory (backed 1:1 by wrapped ERC-7984 holdings) so residual settlement
///      can synchronously enforce solvency before finalizing an epoch. Never touches gross CoW-matched volume.
contract AntiphaseReserve is ZamaMultiChainConfig, Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    IERC7984ERC20Wrapper public immutable cUSDC;
    IERC7984ERC20Wrapper public immutable cWBNB;
    IERC20 public immutable underlyingUSDC;
    IERC20 public immutable underlyingWBNB;
    uint256 public immutable usdcRate;
    uint256 public immutable wbnbRate;

    address public vault;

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
    error InsufficientReserveWbnb(uint64 required, uint64 available);
    error InsufficientReserveUsdc(uint64 required, uint64 available);

    event VaultUpdated(address indexed vault);
    event ReserveSeeded(address indexed provider, uint64 usdcAdded, uint64 wbnbAdded);
    event ResidualSettled(bool indexed isNetBuy, uint64 inAmount, uint64 outAmount);
    event ReserveWithdrawn(address indexed to, uint64 usdcAmount, uint64 wbnbAmount);

    modifier onlyVault() {
        if (msg.sender != vault) revert OnlyVault();
        _;
    }

    constructor(address cUSDC_, address cWBNB_) Ownable(msg.sender) {
        if (cUSDC_ == address(0) || cWBNB_ == address(0)) revert InvalidAddress();
        cUSDC = IERC7984ERC20Wrapper(cUSDC_);
        cWBNB = IERC7984ERC20Wrapper(cWBNB_);
        underlyingUSDC = IERC20(cUSDC.underlying());
        underlyingWBNB = IERC20(cWBNB.underlying());
        usdcRate = cUSDC.rate();
        wbnbRate = cWBNB.rate();
    }

    /// @notice Binds the AntiphaseVault allowed to settle post-netting residuals.
    function setVault(address vault_) external onlyOwner {
        if (vault_ == address(0)) revert InvalidAddress();
        vault = vault_;
        emit VaultUpdated(vault_);
    }

    /// @notice Deposits underlying USDC and/or WBNB, wraps into ERC-7984, and credits plaintext reserve accounting.
    /// @param usdcRawAmount Underlying USDC amount (in underlying decimals, e.g. 6 for USDCMock).
    /// @param wbnbRawAmount Underlying WBNB amount (in underlying decimals, e.g. 18 for WBNBMock).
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

    /// @notice Called by AntiphaseVault after it transfers `usdcReceived` cUSDC into Reserve during net-BUY finalization.
    function settleNetBuy(uint64 usdcReceived, uint64 wbnbToVault) external onlyVault nonReentrant {
        if (wbnbToVault == 0) revert InvalidAmount();
        if (availableWbnb < wbnbToVault) revert InsufficientReserveWbnb(wbnbToVault, availableWbnb);

        availableWbnb -= wbnbToVault;
        availableUsdc += usdcReceived;
        settledResidualEpochs += 1;
        cumulativeWbnbSupplied += wbnbToVault;

        euint64 encOut = FHE.asEuint64(wbnbToVault);
        FHE.allowTransient(encOut, address(cWBNB));
        IERC7984(address(cWBNB)).confidentialTransfer(vault, encOut);

        emit ResidualSettled(true, usdcReceived, wbnbToVault);
    }

    /// @notice Called by AntiphaseVault after it transfers `wbnbReceived` cWBNB into Reserve during net-SELL finalization.
    function settleNetSell(uint64 wbnbReceived, uint64 usdcToVault) external onlyVault nonReentrant {
        if (usdcToVault == 0) revert InvalidAmount();
        if (availableUsdc < usdcToVault) revert InsufficientReserveUsdc(usdcToVault, availableUsdc);

        availableUsdc -= usdcToVault;
        availableWbnb += wbnbReceived;
        settledResidualEpochs += 1;
        cumulativeUsdcSupplied += usdcToVault;

        euint64 encOut = FHE.asEuint64(usdcToVault);
        FHE.allowTransient(encOut, address(cUSDC));
        IERC7984(address(cUSDC)).confidentialTransfer(vault, encOut);

        emit ResidualSettled(false, wbnbReceived, usdcToVault);
    }

    /// @notice Allows owner to withdraw confidential inventory from the reserve.
    function withdrawReserve(address to, uint64 usdcAmount, uint64 wbnbAmount) external onlyOwner nonReentrant {
        if (to == address(0)) revert InvalidAddress();
        if (usdcAmount > availableUsdc) revert InsufficientReserveUsdc(usdcAmount, availableUsdc);
        if (wbnbAmount > availableWbnb) revert InsufficientReserveWbnb(wbnbAmount, availableWbnb);

        if (usdcAmount > 0) {
            availableUsdc -= usdcAmount;
            euint64 encUsdc = FHE.asEuint64(usdcAmount);
            FHE.allowTransient(encUsdc, address(cUSDC));
            IERC7984(address(cUSDC)).confidentialTransfer(to, encUsdc);
        }

        if (wbnbAmount > 0) {
            availableWbnb -= wbnbAmount;
            euint64 encWbnb = FHE.asEuint64(wbnbAmount);
            FHE.allowTransient(encWbnb, address(cWBNB));
            IERC7984(address(cWBNB)).confidentialTransfer(to, encWbnb);
        }

        emit ReserveWithdrawn(to, usdcAmount, wbnbAmount);
    }
}
