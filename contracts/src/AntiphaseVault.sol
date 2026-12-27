// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {FHE, ebool, euint32, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {AntiphasePriceOracle} from "./AntiphasePriceOracle.sol";
import {AntiphaseReserve} from "./AntiphaseReserve.sol";

/// @title AntiphaseVault
/// @notice Confidential FHE CoW Batch TWAP/DCA Vault on BNB Smart Chain powered by Zama FHEVM & ERC-7984.
/// @dev Hardened v2.1 invariants:
///      1. Strict epoch deadline & pricing window: `submitIntent` and `executeScheduleSlice` revert once
///         `block.timestamp >= closesAt`; `closeEpoch` auto-aborts for 100% refunds if called after `closesAt + MAX_CLOSE_GRACE`.
///      2. Mandatory live Chainlink clearing: `oracle` and `reserve` are immutable; `closeEpoch` requires a live fresh
///         Chainlink round (`<= 1 hour`); stale oracle triggers permissionless `abortEpochOnStaleOracle` for 100% refunds.
///      3. Minimum-notional encrypted quorum (`>= $10 cUSDC` or `>= 0.02 cWBNB` on-chain floor) blocks dust Sybil unmasking.
///      4. Bounded, 24h-timelocked vault parameter changes (`10s <= epochDuration <= 7 days`, `2 <= quorum <= 16`)
///         plus Ownable2Step / renounceable ownership.
///      5. Constant-path `submitIntent` & `claim`: BUY, SELL, and DECOY (0,0) execute identical ERC-7984 dual-leg
///         control flow, log counts, gas, and HCU profile once token handles are initialized.
///      6. Overflow-clamped TWAP schedules with observable refund handles & version-tracked single-epoch auditor access.
contract AntiphaseVault is ZamaMultiChainConfig, Ownable2Step, ReentrancyGuard {
    uint64 public constant PRICE_SCALE = 1_000_000;
    uint16 public constant MAX_SCHEDULE_SLICES = 64;
    uint32 public constant MIN_ALLOWED_QUORUM = 2;
    uint32 public constant MAX_ALLOWED_QUORUM = 16;
    uint32 public constant MIN_EPOCH_DURATION = 10;
    uint32 public constant MAX_EPOCH_DURATION = 7 days;
    uint64 public constant MIN_NOTIONAL_USDC = 10_000_000; // $10.00 on-chain anti-dust floor
    uint64 public constant MIN_NOTIONAL_WBNB = 20_000; // 0.02 cWBNB on-chain anti-dust floor
    uint48 public constant DECRYPT_TIMEOUT = 1 hours;
    uint48 public constant MAX_CLOSE_GRACE = 10 minutes;
    uint48 public constant PARAM_CHANGE_DELAY = 24 hours;

    enum EpochStatus {
        Open,
        Decrypting,
        Finalized,
        Aborted
    }

    struct Epoch {
        EpochStatus status;
        uint48 openedAt;
        uint48 closesAt;
        uint48 closedAt;
        uint64 clearingPriceE6;
        uint32 submissionCount;
        uint32 minActiveQuorum;
        uint64 minActiveBuyUsdc;
        uint64 minActiveSellWbnb;
        euint64 totalBuyUsdc;
        euint64 totalSellWbnb;
        euint32 activeOrderCount;
        ebool quorumMetHandle;
        euint64 netWbnbFromReserveHandle;
        euint64 netUsdcFromReserveHandle;
        bool quorumMet;
        uint64 clearedNetWbnb;
        uint64 clearedNetUsdc;
        uint64 reserveUsdcPaid;
        uint64 reserveWbnbPaid;
    }

    struct EpochPosition {
        bool initialized;
        bool claimed;
        euint64 buyUsdc;
        euint64 sellWbnb;
        ebool hasActive;
        euint64 claimedUsdc;
        euint64 claimedWbnb;
    }

    struct TwapSchedule {
        address owner;
        bool active;
        uint16 totalSlices;
        uint16 slicesExecuted;
        uint256 nextEpochId;
        euint64 sliceBuyUsdc;
        euint64 sliceSellWbnb;
        euint64 remainingBuyUsdc;
        euint64 remainingSellWbnb;
    }

    struct PendingVaultParams {
        uint32 epochDuration;
        uint32 minActiveQuorum;
        uint64 minActiveBuyUsdc;
        uint64 minActiveSellWbnb;
        uint48 executeAfter;
        bool active;
    }

    IERC7984 public immutable cUSDC;
    IERC7984 public immutable cWBNB;
    AntiphasePriceOracle public immutable oracle;
    AntiphaseReserve public immutable reserve;

    uint32 public epochDuration;
    uint32 public minActiveQuorum;
    uint64 public minActiveBuyUsdc;
    uint64 public minActiveSellWbnb;
    uint256 public currentEpochId;
    uint256 public nextScheduleId = 1;
    uint256 public decryptingEpochCount;
    PendingVaultParams public pendingParams;

    mapping(uint256 epochId => Epoch) internal _epochs;
    mapping(uint256 epochId => mapping(address trader => EpochPosition)) public positions;
    mapping(uint256 scheduleId => TwapSchedule) public schedules;
    mapping(uint256 epochId => mapping(address trader => uint32)) public positionVersion;
    mapping(uint256 epochId => mapping(address trader => mapping(address auditor => uint32))) public auditGrantVersion;
    mapping(uint256 epochId => mapping(address trader => mapping(address auditor => bool))) public auditGranted;

    error InvalidAddress();
    error InvalidConfig();
    error InvalidEpoch(uint256 epochId);
    error EpochNotOpen(uint256 epochId);
    error EpochSubmissionWindowClosed(uint256 epochId, uint48 closesAt);
    error EpochStillOpen(uint256 epochId, uint48 closesAt);
    error EpochNotDecrypting(uint256 epochId);
    error EpochNotSettled(uint256 epochId);
    error OracleNotLive();
    error OracleIsLive();
    error DecryptTimeoutNotReached(uint256 epochId, uint48 unlockAt);
    error InvalidNettingState(uint64 netWbnb, uint64 netUsdc);
    error NoPositionInEpoch(uint256 epochId, address trader);
    error AlreadyClaimed(uint256 epochId, address trader);
    error InvalidSliceCount(uint16 totalSlices);
    error InvalidStartEpoch(uint256 startEpochId, uint256 currentEpochId);
    error ScheduleNotActive(uint256 scheduleId);
    error SliceNotDueYet(uint256 scheduleId, uint256 nextEpochId, uint256 currentEpochId);
    error NotScheduleOwner(uint256 scheduleId);
    error ParamChangeNotQueued();
    error ParamChangeTimelockActive(uint48 executeAfter);

    event EpochOpened(
        uint256 indexed epochId,
        uint48 openedAt,
        uint48 closesAt,
        uint32 minActiveQuorum,
        uint64 minActiveBuyUsdc,
        uint64 minActiveSellWbnb
    );
    event IntentSubmitted(uint256 indexed epochId, address indexed trader, uint32 submissionIndex);
    event EpochClosedForDecryption(
        uint256 indexed epochId,
        uint64 clearingPriceE6,
        uint32 submissionCount,
        bytes32 quorumMetHandle,
        bytes32 netWbnbFromReserveHandle,
        bytes32 netUsdcFromReserveHandle
    );
    event EpochFinalized(
        uint256 indexed epochId,
        uint64 clearingPriceE6,
        uint64 netWbnbFromReserve,
        uint64 netUsdcFromReserve,
        uint64 reserveUsdcPaid,
        uint64 reserveWbnbPaid
    );
    event EpochAborted(uint256 indexed epochId, uint32 submissionCount);
    event EpochClaimed(
        uint256 indexed epochId,
        address indexed trader,
        bytes32 claimedUsdcHandle,
        bytes32 claimedWbnbHandle
    );
    event AuditAccessGranted(
        uint256 indexed epochId,
        address indexed trader,
        address indexed auditor,
        bool includesClaimedReceipts,
        uint32 grantedVersion
    );
    event TwapScheduleCreated(
        uint256 indexed scheduleId,
        address indexed owner,
        uint16 totalSlices,
        uint256 startEpochId
    );
    event TwapSliceExecuted(
        uint256 indexed scheduleId,
        uint256 indexed epochId,
        address indexed owner,
        uint16 sliceNumber,
        uint16 totalSlices
    );
    event TwapScheduleCompleted(
        uint256 indexed scheduleId,
        address indexed owner,
        bytes32 dustRefundUsdcHandle,
        bytes32 dustRefundWbnbHandle
    );
    event TwapScheduleCancelled(
        uint256 indexed scheduleId,
        address indexed owner,
        uint16 slicesExecuted,
        bytes32 refundedUsdcHandle,
        bytes32 refundedWbnbHandle
    );
    event VaultParametersQueued(
        uint32 epochDuration,
        uint32 minActiveQuorum,
        uint64 minActiveBuyUsdc,
        uint64 minActiveSellWbnb,
        uint48 executeAfter
    );
    event VaultParametersCancelled();
    event VaultParametersUpdated(
        uint32 epochDuration,
        uint32 minActiveQuorum,
        uint64 minActiveBuyUsdc,
        uint64 minActiveSellWbnb
    );

    constructor(
        address cUSDC_,
        address cWBNB_,
        address oracle_,
        address reserve_,
        uint32 epochDuration_,
        uint32 minActiveQuorum_,
        uint64 minActiveBuyUsdc_,
        uint64 minActiveSellWbnb_
    ) Ownable(msg.sender) {
        if (
            cUSDC_ == address(0) ||
            cWBNB_ == address(0) ||
            oracle_ == address(0) ||
            reserve_ == address(0)
        ) revert InvalidAddress();
        if (
            epochDuration_ < MIN_EPOCH_DURATION ||
            epochDuration_ > MAX_EPOCH_DURATION ||
            minActiveQuorum_ < MIN_ALLOWED_QUORUM ||
            minActiveQuorum_ > MAX_ALLOWED_QUORUM ||
            minActiveBuyUsdc_ < MIN_NOTIONAL_USDC ||
            minActiveSellWbnb_ < MIN_NOTIONAL_WBNB
        ) {
            revert InvalidConfig();
        }

        cUSDC = IERC7984(cUSDC_);
        cWBNB = IERC7984(cWBNB_);
        oracle = AntiphasePriceOracle(oracle_);
        reserve = AntiphaseReserve(reserve_);
        epochDuration = epochDuration_;
        minActiveQuorum = minActiveQuorum_;
        minActiveBuyUsdc = minActiveBuyUsdc_;
        minActiveSellWbnb = minActiveSellWbnb_;

        _openNextEpoch();
    }

    /// @notice Submits an encrypted BUY, SELL, or DECOY (0, 0) intent strictly before `ep.closesAt`.
    /// @dev Unconditionally transfers both cUSDC and cWBNB (encrypted 0 on the unused leg) and records the
    ///      actual transferred ciphertexts returned by ERC-7984 to prevent over-balance griefing.
    function submitIntent(
        uint256 epochId,
        externalEuint64 encBuyUsdc,
        externalEuint64 encSellWbnb,
        bytes calldata inputProof
    ) external nonReentrant {
        if (epochId != currentEpochId) revert EpochNotOpen(epochId);
        Epoch storage ep = _epochs[epochId];
        if (ep.status != EpochStatus.Open) revert EpochNotOpen(epochId);
        if (block.timestamp >= ep.closesAt) revert EpochSubmissionWindowClosed(epochId, ep.closesAt);

        euint64 reqBuy = FHE.fromExternal(encBuyUsdc, inputProof);
        euint64 reqSell = FHE.fromExternal(encSellWbnb, inputProof);

        FHE.allowTransient(reqBuy, address(cUSDC));
        FHE.allowTransient(reqSell, address(cWBNB));

        euint64 actualBuy = cUSDC.confidentialTransferFrom(msg.sender, address(this), reqBuy);
        euint64 actualSell = cWBNB.confidentialTransferFrom(msg.sender, address(this), reqSell);

        _recordEpochSlice(ep, epochId, msg.sender, actualBuy, actualSell);
    }

    /// @notice Creates a multi-epoch encrypted TWAP/DCA schedule escrowing all slices upfront in ERC-7984.
    /// @dev Clamps each encrypted slice to `type(uint64).max / totalSlices` prior to `FHE.mul` so 64-bit wraparound
    ///      cannot occur, while preserving identical constant-path execution across BUY, SELL, and DECOY.
    function createSchedule(
        externalEuint64 encSliceBuyUsdc,
        externalEuint64 encSliceSellWbnb,
        bytes calldata inputProof,
        uint16 totalSlices,
        uint256 startEpochId
    ) external nonReentrant returns (uint256 scheduleId) {
        if (totalSlices < 2 || totalSlices > MAX_SCHEDULE_SLICES) revert InvalidSliceCount(totalSlices);
        if (startEpochId < currentEpochId) revert InvalidStartEpoch(startEpochId, currentEpochId);

        euint64 actualTotalBuy;
        euint64 actualTotalSell;
        {
            euint64 maxSafeSlice = FHE.asEuint64(type(uint64).max / uint64(totalSlices));
            euint64 reqSliceBuy = FHE.min(FHE.fromExternal(encSliceBuyUsdc, inputProof), maxSafeSlice);
            euint64 reqSliceSell = FHE.min(FHE.fromExternal(encSliceSellWbnb, inputProof), maxSafeSlice);

            euint64 totalBuyReq = FHE.mul(reqSliceBuy, uint64(totalSlices));
            euint64 totalSellReq = FHE.mul(reqSliceSell, uint64(totalSlices));

            FHE.allowTransient(totalBuyReq, address(cUSDC));
            FHE.allowTransient(totalSellReq, address(cWBNB));

            actualTotalBuy = cUSDC.confidentialTransferFrom(msg.sender, address(this), totalBuyReq);
            actualTotalSell = cWBNB.confidentialTransferFrom(msg.sender, address(this), totalSellReq);
        }

        // Derive guaranteed-solvent per-slice amounts from actual escrowed balances
        euint64 actualSliceBuy = FHE.div(actualTotalBuy, uint64(totalSlices));
        euint64 actualSliceSell = FHE.div(actualTotalSell, uint64(totalSlices));

        scheduleId = nextScheduleId++;
        schedules[scheduleId] = TwapSchedule({
            owner: msg.sender,
            active: true,
            totalSlices: totalSlices,
            slicesExecuted: 0,
            nextEpochId: startEpochId,
            sliceBuyUsdc: actualSliceBuy,
            sliceSellWbnb: actualSliceSell,
            remainingBuyUsdc: actualTotalBuy,
            remainingSellWbnb: actualTotalSell
        });

        FHE.allowThis(actualSliceBuy);
        FHE.allow(actualSliceBuy, msg.sender);
        FHE.allowThis(actualSliceSell);
        FHE.allow(actualSliceSell, msg.sender);
        FHE.allowThis(actualTotalBuy);
        FHE.allow(actualTotalBuy, msg.sender);
        FHE.allowThis(actualTotalSell);
        FHE.allow(actualTotalSell, msg.sender);

        emit TwapScheduleCreated(scheduleId, msg.sender, totalSlices, startEpochId);
    }

    /// @notice Permissionlessly drips the next due encrypted slice into `currentEpochId` strictly before `closesAt`.
    function executeScheduleSlice(uint256 scheduleId) external nonReentrant {
        TwapSchedule storage sc = schedules[scheduleId];
        if (!sc.active || sc.slicesExecuted >= sc.totalSlices) revert ScheduleNotActive(scheduleId);

        uint256 epId = currentEpochId;
        if (epId < sc.nextEpochId) revert SliceNotDueYet(scheduleId, sc.nextEpochId, epId);

        Epoch storage ep = _epochs[epId];
        if (ep.status != EpochStatus.Open) revert EpochNotOpen(epId);
        if (block.timestamp >= ep.closesAt) revert EpochSubmissionWindowClosed(epId, ep.closesAt);

        euint64 dripBuy = FHE.min(sc.sliceBuyUsdc, sc.remainingBuyUsdc);
        euint64 dripSell = FHE.min(sc.sliceSellWbnb, sc.remainingSellWbnb);

        euint64 nextRemBuy = FHE.sub(sc.remainingBuyUsdc, dripBuy);
        euint64 nextRemSell = FHE.sub(sc.remainingSellWbnb, dripSell);

        sc.slicesExecuted += 1;
        sc.nextEpochId = epId + 1;

        bool completed = sc.slicesExecuted == sc.totalSlices;
        if (completed) {
            sc.active = false;
            euint64 zero64 = FHE.asEuint64(0);
            sc.remainingBuyUsdc = zero64;
            sc.remainingSellWbnb = zero64;
            FHE.allowThis(zero64);

            FHE.allowTransient(nextRemBuy, address(cUSDC));
            FHE.allowTransient(nextRemSell, address(cWBNB));
            euint64 dustUsdc = cUSDC.confidentialTransfer(sc.owner, nextRemBuy);
            euint64 dustWbnb = cWBNB.confidentialTransfer(sc.owner, nextRemSell);
            FHE.allow(dustUsdc, sc.owner);
            FHE.allow(dustWbnb, sc.owner);
            emit TwapScheduleCompleted(scheduleId, sc.owner, euint64.unwrap(dustUsdc), euint64.unwrap(dustWbnb));
        } else {
            sc.remainingBuyUsdc = nextRemBuy;
            sc.remainingSellWbnb = nextRemSell;
            FHE.allowThis(nextRemBuy);
            FHE.allow(nextRemBuy, sc.owner);
            FHE.allowThis(nextRemSell);
            FHE.allow(nextRemSell, sc.owner);
        }

        _recordEpochSlice(ep, epId, sc.owner, dripBuy, dripSell);

        emit TwapSliceExecuted(scheduleId, epId, sc.owner, sc.slicesExecuted, sc.totalSlices);
    }

    /// @notice Cancels remaining unexecuted slices of a TWAP/DCA schedule and refunds escrowed balances.
    function cancelSchedule(uint256 scheduleId) external nonReentrant {
        TwapSchedule storage sc = schedules[scheduleId];
        if (sc.owner != msg.sender) revert NotScheduleOwner(scheduleId);
        if (!sc.active) revert ScheduleNotActive(scheduleId);

        sc.active = false;
        euint64 remBuy = sc.remainingBuyUsdc;
        euint64 remSell = sc.remainingSellWbnb;

        euint64 zero64 = FHE.asEuint64(0);
        sc.remainingBuyUsdc = zero64;
        sc.remainingSellWbnb = zero64;
        FHE.allowThis(zero64);

        FHE.allowTransient(remBuy, address(cUSDC));
        FHE.allowTransient(remSell, address(cWBNB));
        euint64 refundedUsdc = cUSDC.confidentialTransfer(msg.sender, remBuy);
        euint64 refundedWbnb = cWBNB.confidentialTransfer(msg.sender, remSell);
        FHE.allow(refundedUsdc, msg.sender);
        FHE.allow(refundedWbnb, msg.sender);

        emit TwapScheduleCancelled(
            scheduleId,
            msg.sender,
            sc.slicesExecuted,
            euint64.unwrap(refundedUsdc),
            euint64.unwrap(refundedWbnb)
        );
    }

    /// @notice Closes an elapsed epoch, executes homomorphic CoW netting + quorum masking, and opens the next epoch.
    /// @dev Requires a live, fresh Chainlink price (`<= 1 hour`) within `MAX_CLOSE_GRACE` after `closesAt`.
    ///      If called after `closesAt + MAX_CLOSE_GRACE` or below minimum quorum, auto-aborts for 100% encrypted refunds.
    function closeEpoch(uint256 epochId) external nonReentrant {
        if (epochId == 0 || epochId > currentEpochId) revert InvalidEpoch(epochId);
        Epoch storage ep = _epochs[epochId];
        if (ep.status != EpochStatus.Open) revert EpochNotOpen(epochId);
        if (block.timestamp < ep.closesAt) revert EpochStillOpen(epochId, ep.closesAt);

        if (epochId == currentEpochId) {
            _openNextEpoch();
        }

        // Fast-path abort if total submissions cannot satisfy minimum active quorum
        // OR if closeEpoch is called past the MAX_CLOSE_GRACE pricing window (blocks delayed price cherry-picking).
        if (ep.submissionCount < ep.minActiveQuorum || block.timestamp > ep.closesAt + MAX_CLOSE_GRACE) {
            ep.status = EpochStatus.Aborted;
            ep.closedAt = uint48(block.timestamp);
            emit EpochAborted(epochId, ep.submissionCount);
            return;
        }

        (uint64 priceE6,, bool isChainlinkLive) = oracle.getPriceE6();
        if (!isChainlinkLive || priceE6 == 0) revert OracleNotLive();

        ep.clearingPriceE6 = priceE6;
        ep.closedAt = uint48(block.timestamp);
        ep.status = EpochStatus.Decrypting;
        decryptingEpochCount += 1;

        euint64 zero64 = FHE.asEuint64(0);
        euint64 neededWbnb = FHE.mulDiv(ep.totalBuyUsdc, PRICE_SCALE, priceE6);
        euint64 neededUsdc = FHE.mulDiv(ep.totalSellWbnb, priceE6, PRICE_SCALE);

        ebool isNetBuy = FHE.gt(neededWbnb, ep.totalSellWbnb);
        ebool isNetSell = FHE.gt(neededUsdc, ep.totalBuyUsdc);

        euint64 rawNetWbnb = FHE.select(isNetBuy, FHE.sub(neededWbnb, ep.totalSellWbnb), zero64);
        euint64 rawNetUsdc = FHE.select(isNetSell, FHE.sub(neededUsdc, ep.totalBuyUsdc), zero64);

        // Thresholded encrypted quorum check over distinct wallets meeting minimum notional
        ebool quorumMet = FHE.ge(ep.activeOrderCount, ep.minActiveQuorum);

        // Mask net imbalance to 0 whenever encrypted quorum fails (blocks single-order & dust probing!)
        euint64 maskedNetWbnb = FHE.select(quorumMet, rawNetWbnb, zero64);
        euint64 maskedNetUsdc = FHE.select(quorumMet, rawNetUsdc, zero64);

        ep.quorumMetHandle = quorumMet;
        ep.netWbnbFromReserveHandle = maskedNetWbnb;
        ep.netUsdcFromReserveHandle = maskedNetUsdc;

        FHE.allowThis(quorumMet);
        FHE.allowThis(maskedNetWbnb);
        FHE.allowThis(maskedNetUsdc);

        FHE.makePubliclyDecryptable(quorumMet);
        FHE.makePubliclyDecryptable(maskedNetWbnb);
        FHE.makePubliclyDecryptable(maskedNetUsdc);

        emit EpochClosedForDecryption(
            epochId,
            priceE6,
            ep.submissionCount,
            ebool.unwrap(quorumMet),
            euint64.unwrap(maskedNetWbnb),
            euint64.unwrap(maskedNetUsdc)
        );
    }

    /// @notice Permissionless escape hatch if the Chainlink feed goes stale after an epoch's deadline.
    /// @dev Rotates to a new epoch and aborts the stale epoch for 100% encrypted refunds instead of settling at a stale price.
    function abortEpochOnStaleOracle(uint256 epochId) external nonReentrant {
        if (epochId == 0 || epochId > currentEpochId) revert InvalidEpoch(epochId);
        Epoch storage ep = _epochs[epochId];
        if (ep.status != EpochStatus.Open) revert EpochNotOpen(epochId);
        if (block.timestamp < ep.closesAt) revert EpochStillOpen(epochId, ep.closesAt);

        (bool ok,,) = oracle.tryGetPriceE6();
        if (ok) revert OracleIsLive();

        if (epochId == currentEpochId) {
            _openNextEpoch();
        }

        ep.status = EpochStatus.Aborted;
        ep.closedAt = uint48(block.timestamp);
        emit EpochAborted(epochId, ep.submissionCount);
    }

    /// @notice Verifies Zama KMS threshold decryption signatures and settles ONLY the post-netting residual.
    function finalizeEpoch(
        uint256 epochId,
        bytes calldata abiEncodedCleartexts,
        bytes calldata decryptionProof
    ) external nonReentrant {
        if (epochId == 0 || epochId > currentEpochId) revert InvalidEpoch(epochId);
        Epoch storage ep = _epochs[epochId];
        if (ep.status != EpochStatus.Decrypting) revert EpochNotDecrypting(epochId);

        bytes32[] memory handles = new bytes32[](3);
        handles[0] = ebool.unwrap(ep.quorumMetHandle);
        handles[1] = euint64.unwrap(ep.netWbnbFromReserveHandle);
        handles[2] = euint64.unwrap(ep.netUsdcFromReserveHandle);

        FHE.checkSignatures(handles, abiEncodedCleartexts, decryptionProof);

        (bool quorumMet, uint64 netWbnbFromReserve, uint64 netUsdcFromReserve) =
            abi.decode(abiEncodedCleartexts, (bool, uint64, uint64));

        ep.quorumMet = quorumMet;
        decryptingEpochCount -= 1;

        if (!quorumMet) {
            ep.status = EpochStatus.Aborted;
            emit EpochAborted(epochId, ep.submissionCount);
            return;
        }

        if (netWbnbFromReserve > 0 && netUsdcFromReserve > 0) {
            revert InvalidNettingState(netWbnbFromReserve, netUsdcFromReserve);
        }

        ep.clearedNetWbnb = netWbnbFromReserve;
        ep.clearedNetUsdc = netUsdcFromReserve;
        ep.status = EpochStatus.Finalized;

        if (netWbnbFromReserve > 0) {
            uint64 payUsdc = uint64(
                (uint256(netWbnbFromReserve) * uint256(ep.clearingPriceE6) + PRICE_SCALE - 1) / PRICE_SCALE
            );
            ep.reserveUsdcPaid = payUsdc;
            euint64 encPayUsdc = FHE.asEuint64(payUsdc);
            FHE.allowTransient(encPayUsdc, address(cUSDC));
            // Solvency holds by construction: exact escrow accumulation and ceil reserve pricing.
            cUSDC.confidentialTransfer(address(reserve), encPayUsdc);
            reserve.settleNetBuy(payUsdc, netWbnbFromReserve);
        } else if (netUsdcFromReserve > 0) {
            uint64 payWbnb = uint64(
                (uint256(netUsdcFromReserve) * PRICE_SCALE + uint256(ep.clearingPriceE6) - 1) /
                    uint256(ep.clearingPriceE6)
            );
            ep.reserveWbnbPaid = payWbnb;
            euint64 encPayWbnb = FHE.asEuint64(payWbnb);
            FHE.allowTransient(encPayWbnb, address(cWBNB));
            cWBNB.confidentialTransfer(address(reserve), encPayWbnb);
            reserve.settleNetSell(payWbnb, netUsdcFromReserve);
        }

        emit EpochFinalized(
            epochId,
            ep.clearingPriceE6,
            netWbnbFromReserve,
            netUsdcFromReserve,
            ep.reserveUsdcPaid,
            ep.reserveWbnbPaid
        );
    }

    /// @notice Escape hatch: aborts an epoch stuck in Decrypting after DECRYPT_TIMEOUT so funds can always be claimed.
    function abortStaleEpoch(uint256 epochId) external nonReentrant {
        if (epochId == 0 || epochId > currentEpochId) revert InvalidEpoch(epochId);
        Epoch storage ep = _epochs[epochId];
        if (ep.status != EpochStatus.Decrypting) revert EpochNotDecrypting(epochId);
        uint48 unlockAt = ep.closedAt + DECRYPT_TIMEOUT;
        if (block.timestamp < unlockAt) revert DecryptTimeoutNotReached(epochId, unlockAt);

        decryptingEpochCount -= 1;
        ep.status = EpochStatus.Aborted;
        emit EpochAborted(epochId, ep.submissionCount);
    }

    /// @notice Pull-based constant-path settlement (or full encrypted refund on Aborted epochs).
    /// @dev Unconditionally transfers both cWBNB and cUSDC (encrypted 0 on unused leg) so BUY, SELL, and DECOY
    ///      claims emit identical log counts, gas, and HCU.
    function claim(uint256 epochId) external nonReentrant {
        if (epochId == 0 || epochId > currentEpochId) revert InvalidEpoch(epochId);
        Epoch storage ep = _epochs[epochId];
        if (ep.status != EpochStatus.Finalized && ep.status != EpochStatus.Aborted) {
            revert EpochNotSettled(epochId);
        }

        EpochPosition storage pos = positions[epochId][msg.sender];
        if (!pos.initialized) revert NoPositionInEpoch(epochId, msg.sender);
        if (pos.claimed) revert AlreadyClaimed(epochId, msg.sender);

        pos.claimed = true;
        positionVersion[epochId][msg.sender] += 1;

        euint64 outWbnb;
        euint64 outUsdc;
        if (ep.status == EpochStatus.Finalized) {
            outWbnb = FHE.mulDiv(pos.buyUsdc, PRICE_SCALE, ep.clearingPriceE6);
            outUsdc = FHE.mulDiv(pos.sellWbnb, ep.clearingPriceE6, PRICE_SCALE);
        } else {
            outUsdc = pos.buyUsdc;
            outWbnb = pos.sellWbnb;
        }

        FHE.allowTransient(outWbnb, address(cWBNB));
        FHE.allowTransient(outUsdc, address(cUSDC));

        euint64 sentWbnb = cWBNB.confidentialTransfer(msg.sender, outWbnb);
        euint64 sentUsdc = cUSDC.confidentialTransfer(msg.sender, outUsdc);

        pos.claimedWbnb = sentWbnb;
        pos.claimedUsdc = sentUsdc;

        FHE.allowThis(sentWbnb);
        FHE.allow(sentWbnb, msg.sender);
        FHE.allowThis(sentUsdc);
        FHE.allow(sentUsdc, msg.sender);

        emit EpochClaimed(epochId, msg.sender, euint64.unwrap(sentUsdc), euint64.unwrap(sentWbnb));
    }

    /// @notice Grants read-only FHE ACL decryption permission to an auditor for ONLY the caller's single-epoch receipt.
    /// @dev Tracks `positionVersion` so callers and auditors can verify via `isAuditAccessCurrent` whether a later
    ///      submission or `claim()` requires refreshing ACL grants.
    function grantAuditAccess(uint256 epochId, address auditor) external {
        if (auditor == address(0)) revert InvalidAddress();
        EpochPosition storage pos = positions[epochId][msg.sender];
        if (!pos.initialized) revert NoPositionInEpoch(epochId, msg.sender);

        FHE.allow(pos.buyUsdc, auditor);
        FHE.allow(pos.sellWbnb, auditor);
        if (pos.claimed) {
            FHE.allow(pos.claimedUsdc, auditor);
            FHE.allow(pos.claimedWbnb, auditor);
        }

        uint32 ver = positionVersion[epochId][msg.sender];
        auditGrantVersion[epochId][msg.sender][auditor] = ver;
        auditGranted[epochId][msg.sender][auditor] = true;
        emit AuditAccessGranted(epochId, msg.sender, auditor, pos.claimed, ver);
    }

    /// @notice Returns true only if `auditor` holds ACL on the latest position/receipt handles for `(epochId, trader)`.
    function isAuditAccessCurrent(uint256 epochId, address trader, address auditor) external view returns (bool) {
        uint32 ver = positionVersion[epochId][trader];
        return ver != 0 && auditGrantVersion[epochId][trader][auditor] == ver;
    }

    /// @notice Returns true if the active Open epoch already contains submitted orders (used by Reserve withdraw gate).
    function hasActiveOpenSubmissions() external view returns (bool) {
        Epoch storage ep = _epochs[currentEpochId];
        return ep.status == EpochStatus.Open && ep.submissionCount > 0;
    }

    /// @notice Queues bounded timing and quorum parameter updates for future epochs behind a 24-hour timelock.
    function queueVaultParameters(
        uint32 epochDuration_,
        uint32 minActiveQuorum_,
        uint64 minActiveBuyUsdc_,
        uint64 minActiveSellWbnb_
    ) external onlyOwner {
        if (
            epochDuration_ < MIN_EPOCH_DURATION ||
            epochDuration_ > MAX_EPOCH_DURATION ||
            minActiveQuorum_ < MIN_ALLOWED_QUORUM ||
            minActiveQuorum_ > MAX_ALLOWED_QUORUM ||
            minActiveBuyUsdc_ < MIN_NOTIONAL_USDC ||
            minActiveSellWbnb_ < MIN_NOTIONAL_WBNB
        ) {
            revert InvalidConfig();
        }
        uint48 executeAfter = uint48(block.timestamp) + PARAM_CHANGE_DELAY;
        pendingParams = PendingVaultParams({
            epochDuration: epochDuration_,
            minActiveQuorum: minActiveQuorum_,
            minActiveBuyUsdc: minActiveBuyUsdc_,
            minActiveSellWbnb: minActiveSellWbnb_,
            executeAfter: executeAfter,
            active: true
        });
        emit VaultParametersQueued(
            epochDuration_,
            minActiveQuorum_,
            minActiveBuyUsdc_,
            minActiveSellWbnb_,
            executeAfter
        );
    }

    /// @notice Cancels a pending timelocked vault parameter update.
    function cancelVaultParameters() external onlyOwner {
        if (!pendingParams.active) revert ParamChangeNotQueued();
        delete pendingParams;
        emit VaultParametersCancelled();
    }

    /// @notice Executes a queued vault parameter update after `PARAM_CHANGE_DELAY` (24 hours).
    function executeVaultParameters() external onlyOwner {
        PendingVaultParams memory pp = pendingParams;
        if (!pp.active) revert ParamChangeNotQueued();
        if (block.timestamp < pp.executeAfter) revert ParamChangeTimelockActive(pp.executeAfter);

        delete pendingParams;
        epochDuration = pp.epochDuration;
        minActiveQuorum = pp.minActiveQuorum;
        minActiveBuyUsdc = pp.minActiveBuyUsdc;
        minActiveSellWbnb = pp.minActiveSellWbnb;

        emit VaultParametersUpdated(pp.epochDuration, pp.minActiveQuorum, pp.minActiveBuyUsdc, pp.minActiveSellWbnb);
    }

    /// @notice Returns public metadata and settlement results for an epoch.
    function getEpochSummary(uint256 epochId)
        external
        view
        returns (
            EpochStatus status,
            uint48 openedAt,
            uint48 closesAt,
            uint48 closedAt,
            uint64 clearingPriceE6,
            uint32 submissionCount,
            uint32 epochMinQuorum,
            bool quorumMet,
            uint64 clearedNetWbnb,
            uint64 clearedNetUsdc,
            uint64 reserveUsdcPaid,
            uint64 reserveWbnbPaid
        )
    {
        Epoch storage ep = _epochs[epochId];
        return (
            ep.status,
            ep.openedAt,
            ep.closesAt,
            ep.closedAt,
            ep.clearingPriceE6,
            ep.submissionCount,
            ep.minActiveQuorum,
            ep.quorumMet,
            ep.clearedNetWbnb,
            ep.clearedNetUsdc,
            ep.reserveUsdcPaid,
            ep.reserveWbnbPaid
        );
    }

    /// @notice Returns the minimum active notional thresholds snapshotted for a given epoch.
    function getEpochThresholds(uint256 epochId)
        external
        view
        returns (uint64 epochMinBuyUsdc, uint64 epochMinSellWbnb)
    {
        Epoch storage ep = _epochs[epochId];
        return (ep.minActiveBuyUsdc, ep.minActiveSellWbnb);
    }

    /// @notice Returns encrypted ciphertext handles stored for an epoch.
    function getEpochCiphertexts(uint256 epochId)
        external
        view
        returns (
            bytes32 totalBuyUsdc,
            bytes32 totalSellWbnb,
            bytes32 activeOrderCount,
            bytes32 quorumMetHandle,
            bytes32 netWbnbFromReserveHandle,
            bytes32 netUsdcFromReserveHandle
        )
    {
        Epoch storage ep = _epochs[epochId];
        return (
            euint64.unwrap(ep.totalBuyUsdc),
            euint64.unwrap(ep.totalSellWbnb),
            euint32.unwrap(ep.activeOrderCount),
            ebool.unwrap(ep.quorumMetHandle),
            euint64.unwrap(ep.netWbnbFromReserveHandle),
            euint64.unwrap(ep.netUsdcFromReserveHandle)
        );
    }

    /// @notice Returns the 3 publicly decryptable handles of an epoch in the exact order checked by `finalizeEpoch`.
    function getEpochDecryptHandles(uint256 epochId) external view returns (bytes32[3] memory handles) {
        Epoch storage ep = _epochs[epochId];
        handles[0] = ebool.unwrap(ep.quorumMetHandle);
        handles[1] = euint64.unwrap(ep.netWbnbFromReserveHandle);
        handles[2] = euint64.unwrap(ep.netUsdcFromReserveHandle);
    }

    /// @notice Returns a user's encrypted position and receipt handles for an epoch.
    function getPositionHandles(uint256 epochId, address trader)
        external
        view
        returns (
            bool initialized,
            bool claimed,
            bytes32 buyUsdcHandle,
            bytes32 sellWbnbHandle,
            bytes32 claimedUsdcHandle,
            bytes32 claimedWbnbHandle
        )
    {
        EpochPosition storage pos = positions[epochId][trader];
        return (
            pos.initialized,
            pos.claimed,
            euint64.unwrap(pos.buyUsdc),
            euint64.unwrap(pos.sellWbnb),
            euint64.unwrap(pos.claimedUsdc),
            euint64.unwrap(pos.claimedWbnb)
        );
    }

    function _openNextEpoch() private {
        uint256 newId = ++currentEpochId;
        Epoch storage ep = _epochs[newId];
        ep.status = EpochStatus.Open;
        ep.openedAt = uint48(block.timestamp);
        ep.closesAt = uint48(block.timestamp) + epochDuration;
        ep.minActiveQuorum = minActiveQuorum;
        ep.minActiveBuyUsdc = minActiveBuyUsdc;
        ep.minActiveSellWbnb = minActiveSellWbnb;

        // Use distinct computed zero handles so the 1st submission in an epoch cannot collide
        // with per-position trivial zero handles (eliminates 1st-tx warm-ACL gas skew).
        euint64 tZero64 = FHE.asEuint64(0);
        euint64 epochZeroBuy = FHE.sub(tZero64, tZero64);
        euint64 epochZeroSell = FHE.add(epochZeroBuy, tZero64);
        euint32 tZero32 = FHE.asEuint32(0);
        euint32 epochZeroCount = FHE.sub(tZero32, tZero32);

        ep.totalBuyUsdc = epochZeroBuy;
        ep.totalSellWbnb = epochZeroSell;
        ep.activeOrderCount = epochZeroCount;

        FHE.allowThis(epochZeroBuy);
        FHE.allowThis(epochZeroSell);
        FHE.allowThis(epochZeroCount);

        emit EpochOpened(newId, ep.openedAt, ep.closesAt, minActiveQuorum, minActiveBuyUsdc, minActiveSellWbnb);
    }

    function _updatePosition(
        Epoch storage ep,
        EpochPosition storage pos,
        address trader,
        euint64 actualBuy,
        euint64 actualSell
    ) private returns (ebool newlyActive) {
        euint64 zero64 = FHE.asEuint64(0);
        bool hasPrev = pos.initialized;

        euint64 nextBuy = FHE.add(hasPrev ? pos.buyUsdc : zero64, actualBuy);
        euint64 nextSell = FHE.add(hasPrev ? pos.sellWbnb : zero64, actualSell);

        ebool prevActive = hasPrev ? pos.hasActive : FHE.asEbool(false);
        ebool posMeetsMin = FHE.or(
            FHE.ge(nextBuy, ep.minActiveBuyUsdc),
            FHE.ge(nextSell, ep.minActiveSellWbnb)
        );
        newlyActive = FHE.and(posMeetsMin, FHE.not(prevActive));
        ebool nextActive = FHE.or(prevActive, posMeetsMin);

        pos.initialized = true;
        pos.buyUsdc = nextBuy;
        pos.sellWbnb = nextSell;
        pos.hasActive = nextActive;

        FHE.allowThis(nextBuy);
        FHE.allow(nextBuy, trader);
        FHE.allowThis(nextSell);
        FHE.allow(nextSell, trader);
        FHE.allowThis(nextActive);
    }

    function _recordEpochSlice(
        Epoch storage ep,
        uint256 epochId,
        address trader,
        euint64 actualBuy,
        euint64 actualSell
    ) private {
        ebool newlyActive = _updatePosition(ep, positions[epochId][trader], trader, actualBuy, actualSell);
        positionVersion[epochId][trader] += 1;

        euint64 nextTotalBuy = FHE.add(ep.totalBuyUsdc, actualBuy);
        euint64 nextTotalSell = FHE.add(ep.totalSellWbnb, actualSell);
        euint32 nextActiveCount = FHE.add(
            ep.activeOrderCount,
            FHE.select(newlyActive, FHE.asEuint32(1), FHE.asEuint32(0))
        );

        ep.totalBuyUsdc = nextTotalBuy;
        ep.totalSellWbnb = nextTotalSell;
        ep.activeOrderCount = nextActiveCount;
        ep.submissionCount += 1;

        FHE.allowThis(nextTotalBuy);
        FHE.allowThis(nextTotalSell);
        FHE.allowThis(nextActiveCount);

        emit IntentSubmitted(epochId, trader, ep.submissionCount);
    }
}
