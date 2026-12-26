// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {FHE, ebool, euint32, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {AntiphasePriceOracle} from "./AntiphasePriceOracle.sol";
import {AntiphaseReserve} from "./AntiphaseReserve.sol";

/// @title AntiphaseVault
/// @notice Confidential FHE CoW Batch TWAP/DCA Vault on BNB Smart Chain powered by Zama FHEVM & ERC-7984.
/// @dev Opposing encrypted BUY (cUSDC -> cWBNB) and SELL (cWBNB -> cUSDC) intents & recurring TWAP/DCA slices
///      cancel homomorphically inside Zama FHE at the live Chainlink BNB/USD oracle price before reaching external
///      liquidity. Key security & privacy properties:
///      1. Constant-path submitIntent & claim: BUY, SELL, and DECOY (0,0) share identical control flow, events,
///         gas profile, and HCU profile once token handles are initialized.
///      2. Anti-grief custody accounting: always records the actual returned handle from ERC-7984 transfers.
///      3. Sybil-resistant encrypted quorum: tracks distinct active non-zero participant addresses inside FHE;
///         decoy wallets cannot force single-order decryption.
///      4. Minimal public disclosure: ONLY `(quorumMet, maskedNetWbnb, maskedNetUsdc)` are marked publicly
///         decryptable and verified via `FHE.checkSignatures`; gross volumes & individual directions remain private.
///      5. Scoped compliance disclosure: `grantAuditAccess` allows a trader to grant read-only ACL access to an
///         auditor for a single epoch without exposing wallet balances or other epochs.
contract AntiphaseVault is ZamaMultiChainConfig, Ownable, ReentrancyGuard {
    uint64 public constant PRICE_SCALE = 1_000_000;
    uint16 public constant MAX_SCHEDULE_SLICES = 64;
    uint32 public constant MIN_ALLOWED_QUORUM = 2;
    uint32 public constant MIN_EPOCH_DURATION = 10;
    uint48 public constant DECRYPT_TIMEOUT = 1 hours;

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

    IERC7984 public immutable cUSDC;
    IERC7984 public immutable cWBNB;
    AntiphasePriceOracle public oracle;
    AntiphaseReserve public reserve;

    uint32 public epochDuration;
    uint32 public minActiveQuorum;
    uint256 public currentEpochId;
    uint256 public nextScheduleId = 1;

    mapping(uint256 epochId => Epoch) internal _epochs;
    mapping(uint256 epochId => mapping(address trader => EpochPosition)) public positions;
    mapping(uint256 scheduleId => TwapSchedule) public schedules;
    mapping(uint256 epochId => mapping(address trader => mapping(address auditor => bool))) public auditGranted;

    error InvalidAddress();
    error InvalidConfig();
    error EpochNotOpen(uint256 epochId);
    error EpochStillOpen(uint256 epochId, uint48 closesAt);
    error EpochNotDecrypting(uint256 epochId);
    error EpochNotSettled(uint256 epochId);
    error DecryptTimeoutNotReached(uint256 epochId, uint48 unlockAt);
    error InvalidNettingState(uint64 netWbnb, uint64 netUsdc);
    error NoPositionInEpoch(uint256 epochId, address trader);
    error AlreadyClaimed(uint256 epochId, address trader);
    error InvalidSliceCount(uint16 totalSlices);
    error InvalidStartEpoch(uint256 startEpochId, uint256 currentEpochId);
    error ScheduleNotActive(uint256 scheduleId);
    error SliceNotDueYet(uint256 scheduleId, uint256 nextEpochId, uint256 currentEpochId);
    error NotScheduleOwner(uint256 scheduleId);

    event EpochOpened(uint256 indexed epochId, uint48 openedAt, uint48 closesAt, uint32 minActiveQuorum);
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
    event EpochClaimed(uint256 indexed epochId, address indexed trader);
    event AuditAccessGranted(uint256 indexed epochId, address indexed trader, address indexed auditor);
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
    event TwapScheduleCancelled(uint256 indexed scheduleId, address indexed owner, uint16 slicesExecuted);
    event VaultParametersUpdated(uint32 epochDuration, uint32 minActiveQuorum, address oracle, address reserve);

    constructor(
        address cUSDC_,
        address cWBNB_,
        address oracle_,
        address reserve_,
        uint32 epochDuration_,
        uint32 minActiveQuorum_
    ) Ownable(msg.sender) {
        if (
            cUSDC_ == address(0) ||
            cWBNB_ == address(0) ||
            oracle_ == address(0) ||
            reserve_ == address(0)
        ) revert InvalidAddress();
        if (epochDuration_ < MIN_EPOCH_DURATION || minActiveQuorum_ < MIN_ALLOWED_QUORUM) {
            revert InvalidConfig();
        }

        cUSDC = IERC7984(cUSDC_);
        cWBNB = IERC7984(cWBNB_);
        oracle = AntiphasePriceOracle(oracle_);
        reserve = AntiphaseReserve(reserve_);
        epochDuration = epochDuration_;
        minActiveQuorum = minActiveQuorum_;

        _openNextEpoch();
    }

    /// @notice Submits an encrypted BUY, SELL, or DECOY (0, 0) intent into the current open epoch.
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

        euint64 reqBuy = FHE.fromExternal(encBuyUsdc, inputProof);
        euint64 reqSell = FHE.fromExternal(encSellWbnb, inputProof);

        FHE.allowTransient(reqBuy, address(cUSDC));
        FHE.allowTransient(reqSell, address(cWBNB));

        euint64 actualBuy = cUSDC.confidentialTransferFrom(msg.sender, address(this), reqBuy);
        euint64 actualSell = cWBNB.confidentialTransferFrom(msg.sender, address(this), reqSell);

        _recordEpochSlice(ep, epochId, msg.sender, actualBuy, actualSell);
    }

    /// @notice Creates a multi-epoch encrypted TWAP/DCA schedule escrowing all slices upfront in ERC-7984.
    /// @dev BUY, SELL, and DECOY schedules follow an identical constant-path transfer footprint.
    /// @param encSliceBuyUsdc Encrypted cUSDC per slice (0 for SELL or DECOY schedules).
    /// @param encSliceSellWbnb Encrypted cWBNB per slice (0 for BUY or DECOY schedules).
    /// @param inputProof Zama ZKPoK proof for the encrypted input pair.
    /// @param totalSlices Number of consecutive epochs to drip across (2..64).
    /// @param startEpochId First epoch eligible for slice execution (>= currentEpochId).
    function createSchedule(
        externalEuint64 encSliceBuyUsdc,
        externalEuint64 encSliceSellWbnb,
        bytes calldata inputProof,
        uint16 totalSlices,
        uint256 startEpochId
    ) external nonReentrant returns (uint256 scheduleId) {
        if (totalSlices < 2 || totalSlices > MAX_SCHEDULE_SLICES) revert InvalidSliceCount(totalSlices);
        if (startEpochId < currentEpochId) revert InvalidStartEpoch(startEpochId, currentEpochId);

        euint64 reqSliceBuy = FHE.fromExternal(encSliceBuyUsdc, inputProof);
        euint64 reqSliceSell = FHE.fromExternal(encSliceSellWbnb, inputProof);

        euint64 totalBuyReq = FHE.mul(reqSliceBuy, uint64(totalSlices));
        euint64 totalSellReq = FHE.mul(reqSliceSell, uint64(totalSlices));

        FHE.allowTransient(totalBuyReq, address(cUSDC));
        FHE.allowTransient(totalSellReq, address(cWBNB));

        euint64 actualTotalBuy = cUSDC.confidentialTransferFrom(msg.sender, address(this), totalBuyReq);
        euint64 actualTotalSell = cWBNB.confidentialTransferFrom(msg.sender, address(this), totalSellReq);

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

    /// @notice Permissionlessly drips the next due encrypted slice of a TWAP/DCA schedule into `currentEpochId`.
    function executeScheduleSlice(uint256 scheduleId) external nonReentrant {
        TwapSchedule storage sc = schedules[scheduleId];
        if (!sc.active || sc.slicesExecuted >= sc.totalSlices) revert ScheduleNotActive(scheduleId);

        uint256 epId = currentEpochId;
        if (epId < sc.nextEpochId) revert SliceNotDueYet(scheduleId, sc.nextEpochId, epId);

        Epoch storage ep = _epochs[epId];
        if (ep.status != EpochStatus.Open) revert EpochNotOpen(epId);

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

            // Return any integer division dust (< totalSlices micro-units) unconditionally
            FHE.allowTransient(nextRemBuy, address(cUSDC));
            FHE.allowTransient(nextRemSell, address(cWBNB));
            cUSDC.confidentialTransfer(sc.owner, nextRemBuy);
            cWBNB.confidentialTransfer(sc.owner, nextRemSell);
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
        cUSDC.confidentialTransfer(msg.sender, remBuy);
        cWBNB.confidentialTransfer(msg.sender, remSell);

        emit TwapScheduleCancelled(scheduleId, msg.sender, sc.slicesExecuted);
    }

    /// @notice Closes an elapsed epoch, executes homomorphic CoW netting + quorum masking, and opens the next epoch.
    /// @dev Only `(quorumMet, maskedNetWbnb, maskedNetUsdc)` are marked publicly decryptable.
    function closeEpoch(uint256 epochId) external nonReentrant {
        Epoch storage ep = _epochs[epochId];
        if (ep.status != EpochStatus.Open) revert EpochNotOpen(epochId);
        if (block.timestamp < ep.closesAt) revert EpochStillOpen(epochId, ep.closesAt);

        if (epochId == currentEpochId) {
            _openNextEpoch();
        }

        // Fast-path abort if total submissions cannot possibly satisfy minimum active quorum
        if (ep.submissionCount < ep.minActiveQuorum) {
            ep.status = EpochStatus.Aborted;
            ep.closedAt = uint48(block.timestamp);
            emit EpochAborted(epochId, ep.submissionCount);
            return;
        }

        (uint64 priceE6,,) = oracle.getPriceE6();
        ep.clearingPriceE6 = priceE6;
        ep.closedAt = uint48(block.timestamp);
        ep.status = EpochStatus.Decrypting;

        euint64 zero64 = FHE.asEuint64(0);
        euint64 neededWbnb = FHE.mulDiv(ep.totalBuyUsdc, PRICE_SCALE, priceE6);
        euint64 neededUsdc = FHE.mulDiv(ep.totalSellWbnb, priceE6, PRICE_SCALE);

        ebool isNetBuy = FHE.gt(neededWbnb, ep.totalSellWbnb);
        ebool isNetSell = FHE.gt(neededUsdc, ep.totalBuyUsdc);

        euint64 rawNetWbnb = FHE.select(isNetBuy, FHE.sub(neededWbnb, ep.totalSellWbnb), zero64);
        euint64 rawNetUsdc = FHE.select(isNetSell, FHE.sub(neededUsdc, ep.totalBuyUsdc), zero64);

        // Sybil-proof encrypted quorum check over distinct non-zero participant addresses
        ebool quorumMet = FHE.ge(ep.activeOrderCount, ep.minActiveQuorum);

        // Mask net imbalance to 0 whenever encrypted quorum fails (blocks single-order probing!)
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

    /// @notice Verifies Zama KMS threshold decryption signatures and settles ONLY the post-netting residual.
    /// @dev When `netWbnbFromReserve == 0 && netUsdcFromReserve == 0` (100% Antiphase CoW match), zero tokens
    ///      move between AntiphaseVault and AntiphaseReserve.
    function finalizeEpoch(
        uint256 epochId,
        bytes calldata abiEncodedCleartexts,
        bytes calldata decryptionProof
    ) external nonReentrant {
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
        Epoch storage ep = _epochs[epochId];
        if (ep.status != EpochStatus.Decrypting) revert EpochNotDecrypting(epochId);
        uint48 unlockAt = ep.closedAt + DECRYPT_TIMEOUT;
        if (block.timestamp < unlockAt) revert DecryptTimeoutNotReached(epochId, unlockAt);

        ep.status = EpochStatus.Aborted;
        emit EpochAborted(epochId, ep.submissionCount);
    }

    /// @notice Pull-based constant-path settlement (or full encrypted refund on Aborted epochs).
    /// @dev Unconditionally transfers both cWBNB and cUSDC (encrypted 0 on unused leg) so BUY, SELL, and DECOY
    ///      claims emit identical logs, gas, and HCU.
    function claim(uint256 epochId) external nonReentrant {
        Epoch storage ep = _epochs[epochId];
        if (ep.status != EpochStatus.Finalized && ep.status != EpochStatus.Aborted) {
            revert EpochNotSettled(epochId);
        }

        EpochPosition storage pos = positions[epochId][msg.sender];
        if (!pos.initialized) revert NoPositionInEpoch(epochId, msg.sender);
        if (pos.claimed) revert AlreadyClaimed(epochId, msg.sender);

        pos.claimed = true;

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

        emit EpochClaimed(epochId, msg.sender);
    }

    /// @notice Grants read-only FHE ACL decryption permission to an auditor for ONLY the caller's single-epoch receipt.
    /// @dev Never exposes the caller's ERC-7984 wallet balances or positions in other epochs.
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

        auditGranted[epochId][msg.sender][auditor] = true;
        emit AuditAccessGranted(epochId, msg.sender, auditor);
    }

    /// @notice Updates configuration for future epochs.
    function setVaultParameters(
        uint32 epochDuration_,
        uint32 minActiveQuorum_,
        address oracle_,
        address reserve_
    ) external onlyOwner {
        if (oracle_ == address(0) || reserve_ == address(0)) revert InvalidAddress();
        if (epochDuration_ < MIN_EPOCH_DURATION || minActiveQuorum_ < MIN_ALLOWED_QUORUM) {
            revert InvalidConfig();
        }
        epochDuration = epochDuration_;
        minActiveQuorum = minActiveQuorum_;
        oracle = AntiphasePriceOracle(oracle_);
        reserve = AntiphaseReserve(reserve_);

        emit VaultParametersUpdated(epochDuration_, minActiveQuorum_, oracle_, reserve_);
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

        emit EpochOpened(newId, ep.openedAt, ep.closesAt, minActiveQuorum);
    }

    function _recordEpochSlice(
        Epoch storage ep,
        uint256 epochId,
        address trader,
        euint64 actualBuy,
        euint64 actualSell
    ) private {
        EpochPosition storage pos = positions[epochId][trader];
        ebool newlyActive;
        {
            euint64 zero64 = FHE.asEuint64(0);
            bool hasPrev = pos.initialized;

            euint64 nextBuy = FHE.add(hasPrev ? pos.buyUsdc : zero64, actualBuy);
            euint64 nextSell = FHE.add(hasPrev ? pos.sellWbnb : zero64, actualSell);

            ebool prevActive = hasPrev ? pos.hasActive : FHE.asEbool(false);
            ebool txHasActive = FHE.or(FHE.gt(actualBuy, zero64), FHE.gt(actualSell, zero64));
            newlyActive = FHE.and(txHasActive, FHE.not(prevActive));
            ebool nextActive = FHE.or(prevActive, txHasActive);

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
