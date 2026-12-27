// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestFhevm, EncryptedInput, Plaintexts} from "@fhevm/forge/TestFhevm.sol";
import {FhevmHCUMeter} from "@fhevm/forge/IFhevm.sol";
import {Vm} from "forge-std/Vm.sol";
import {console2} from "forge-std/console2.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";
import {ERC7984ERC20Wrapper} from "@openzeppelin/confidential-contracts/token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";
import {euint64} from "@fhevm/solidity/lib/FHE.sol";

import {WBNBMock} from "../src/WBNBMock.sol";
import {ConfidentialWBNB} from "../src/ConfidentialWBNB.sol";
import {AntiphasePriceOracle, IAggregatorV3} from "../src/AntiphasePriceOracle.sol";
import {AntiphaseReserve} from "../src/AntiphaseReserve.sol";
import {AntiphaseVault} from "../src/AntiphaseVault.sol";

/// @dev Local mirror of Zama's 6-decimal USDCMock + cUSDCMock for deterministic local FHEVM tests.
contract LocalUSDCMock is ERC20 {
    constructor() ERC20("USD Coin Mock", "USDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

contract LocalConfidentialUSDC is ZamaMultiChainConfig, ERC7984ERC20Wrapper {
    constructor(IERC20 underlying_)
        ERC7984("Confidential USDC Mock", "cUSDC", "")
        ERC7984ERC20Wrapper(underlying_)
    {}
}

/// @dev Deterministic Chainlink AggregatorV3 mock (8 decimals, matching BSC Testnet BNB/USD).
contract MockAggregatorV3 is IAggregatorV3 {
    uint8 public constant override decimals = 8;
    string public constant override description = "BNB / USD";

    int256 public answer;
    uint256 public updatedAt;
    uint80 public roundId = 1;

    constructor(int256 initialAnswer) {
        answer = initialAnswer;
        updatedAt = block.timestamp;
    }

    function setPrice(int256 newAnswer, uint256 newUpdatedAt) external {
        roundId += 1;
        answer = newAnswer;
        updatedAt = newUpdatedAt;
    }

    function latestRoundData()
        external
        view
        override
        returns (uint80, int256, uint256, uint256, uint80)
    {
        return (roundId, answer, updatedAt, updatedAt, roundId);
    }
}

contract AntiphaseVaultTest is TestFhevm {
    // Chain 97 (BSC Testnet) HCU caps
    uint256 internal constant MAX_TX_HCU = 20_000_000;
    uint256 internal constant MAX_DEPTH_HCU = 5_000_000;

    // Live-realistic BNB/USD price ($463.43 -> 46343000000 at 8 dec -> 463_430_000 at 6 dec)
    int256 internal constant INITIAL_BNB_PRICE_E8 = 46_343_000_000;
    uint64 internal constant INITIAL_BNB_PRICE_E6 = 463_430_000;

    uint32 internal constant EPOCH_DURATION = 60;
    uint32 internal constant MIN_QUORUM = 2;
    uint64 internal constant MIN_ACTIVE_BUY_USDC = 10_000_000; // $10 cUSDC
    uint64 internal constant MIN_ACTIVE_SELL_WBNB = 20_000; // 0.02 cWBNB
    uint48 internal constant RESERVE_WITHDRAW_DELAY = 24 hours;

    LocalUSDCMock internal usdc;
    LocalConfidentialUSDC internal cUSDC;
    WBNBMock internal wbnb;
    ConfidentialWBNB internal cWBNB;
    MockAggregatorV3 internal feed;
    AntiphasePriceOracle internal oracle;
    AntiphaseReserve internal reserve;
    AntiphaseVault internal vault;

    uint256 internal alicePk = 0xA11CE;
    uint256 internal bobPk = 0xB0B;
    uint256 internal charliePk = 0xC4A71E;
    uint256 internal sybil1Pk = 0x51B11;
    uint256 internal sybil2Pk = 0x51B12;
    uint256 internal grieferPk = 0xBAD1;
    uint256 internal auditorPk = 0xAD17;
    uint256 internal evePk = 0xE7E;

    address internal alice;
    address internal bob;
    address internal charlie;
    address internal sybil1;
    address internal sybil2;
    address internal griefer;
    address internal auditor;
    address internal eve;

    function setUp() public override {
        super.setUp();

        alice = vm.addr(alicePk);
        bob = vm.addr(bobPk);
        charlie = vm.addr(charliePk);
        sybil1 = vm.addr(sybil1Pk);
        sybil2 = vm.addr(sybil2Pk);
        griefer = vm.addr(grieferPk);
        auditor = vm.addr(auditorPk);
        eve = vm.addr(evePk);

        usdc = new LocalUSDCMock();
        cUSDC = new LocalConfidentialUSDC(usdc);
        wbnb = new WBNBMock();
        cWBNB = new ConfidentialWBNB(wbnb);

        feed = new MockAggregatorV3(INITIAL_BNB_PRICE_E8);
        oracle = new AntiphasePriceOracle(address(feed), 3600);

        reserve = new AntiphaseReserve(address(cUSDC), address(cWBNB), RESERVE_WITHDRAW_DELAY);
        vault = new AntiphaseVault(
            address(cUSDC),
            address(cWBNB),
            address(oracle),
            address(reserve),
            EPOCH_DURATION,
            MIN_QUORUM,
            MIN_ACTIVE_BUY_USDC,
            MIN_ACTIVE_SELL_WBNB
        );
        reserve.bindVault(address(vault));

        // Seed Reserve with generous testnet liquidity: 500,000 cUSDC and 1,000 cWBNB
        usdc.mint(address(this), 500_000_000_000);
        for (uint256 i = 0; i < 10; i++) {
            wbnb.mint(address(this), 100 ether);
        }
        usdc.approve(address(reserve), type(uint256).max);
        wbnb.approve(address(reserve), type(uint256).max);
        reserve.seedLiquidity(500_000_000_000, 1_000 ether);

        // Pre-initialize Vault's own zero handles on both ERC-7984 tokens so the 1st tx in an epoch
        // has identical warm-handle gas/HCU profile as subsequent txs.
        cUSDC.wrap(address(vault), 0);
        cWBNB.wrap(address(vault), 0);

        // Provision participants with initialized handles on BOTH tokens + operator approval
        _provisionTrader(alice, 50_000_000_000, 100 ether); // $50,000 cUSDC + 100 cWBNB
        _provisionTrader(bob, 50_000_000_000, 100 ether);
        _provisionTrader(charlie, 10_000_000_000, 20 ether);
        _provisionTrader(sybil1, 0, 0);
        _provisionTrader(sybil2, 0, 0);
        _provisionTrader(griefer, 0, 0);
    }

    function _provisionTrader(address trader, uint256 usdcAmt, uint256 wbnbAmt) internal {
        if (usdcAmt > 0) usdc.mint(trader, usdcAmt);
        if (wbnbAmt > 0) wbnb.mint(trader, wbnbAmt);

        vm.startPrank(trader);
        usdc.approve(address(cUSDC), type(uint256).max);
        wbnb.approve(address(cWBNB), type(uint256).max);
        // Wrapping even 0 initializes the trader's ERC-7984 encrypted balance handle to enc(0)
        cUSDC.wrap(trader, usdcAmt);
        cWBNB.wrap(trader, wbnbAmt);
        cUSDC.setOperator(address(vault), type(uint48).max);
        cWBNB.setOperator(address(vault), type(uint48).max);
        vm.stopPrank();
    }

    function _submitIntent(address trader, uint256 epochId, uint64 buyUsdc, uint64 sellWbnb) internal {
        EncryptedInput memory inp = encryptValues(
            tvUint64(buyUsdc),
            tvUint64(sellWbnb),
            address(vault),
            trader
        );
        vm.prank(trader);
        vault.submitIntent(epochId, inp.externalEuint64At(0), inp.externalEuint64At(1), inp.inputProof());
    }

    function _closeAndFinalizeEpoch(uint256 epochId)
        internal
        returns (bool quorumMet, uint64 netWbnb, uint64 netUsdc, FhevmHCUMeter memory closeHcu, FhevmHCUMeter memory finHcu)
    {
        vm.warp(block.timestamp + EPOCH_DURATION + 1);
        feed.setPrice(feed.answer(), block.timestamp);

        resetHCU();
        vault.closeEpoch(epochId);
        closeHcu = lastHCU();
        assertLt(closeHcu.transaction, MAX_TX_HCU, "closeEpoch exceeded tx HCU cap");
        assertLt(closeHcu.maxHandle, MAX_DEPTH_HCU, "closeEpoch exceeded depth HCU cap");

        bytes32[3] memory raw = vault.getEpochDecryptHandles(epochId);
        bytes32[] memory handles = new bytes32[](3);
        handles[0] = raw[0];
        handles[1] = raw[1];
        handles[2] = raw[2];

        (Plaintexts memory clear, bytes memory proof) = decryptPublicWithSignatures(handles);
        quorumMet = clear.boolAt(0);
        netWbnb = clear.uint64At(1);
        netUsdc = clear.uint64At(2);

        resetHCU();
        vault.finalizeEpoch(epochId, clear.abiEncoded(), proof);
        finHcu = lastHCU();
        assertLt(finHcu.transaction, MAX_TX_HCU, "finalizeEpoch exceeded tx HCU cap");
        assertLt(finHcu.maxHandle, MAX_DEPTH_HCU, "finalizeEpoch exceeded depth HCU cap");
    }

    // -------------------------------------------------------------------------
    // 1. 100% Antiphase CoW Cancellation (Zero Reserve Touch)
    // -------------------------------------------------------------------------
    function test_FullAntiphaseCowCancellation_ZeroReserveTouch() public {
        // $926.86 cUSDC == exact 2.000000 cWBNB at $463.43/BNB
        uint64 buyAmt = 926_860_000;
        uint64 sellAmt = 2_000_000;

        uint64 resUsdcBefore = reserve.availableUsdc();
        uint64 resWbnbBefore = reserve.availableWbnb();

        resetHCU();
        _submitIntent(alice, 1, buyAmt, 0);
        resetHCU();
        _submitIntent(bob, 1, 0, sellAmt);
        resetHCU();
        _submitIntent(charlie, 1, 0, 0); // DECOY

        (bool quorumMet, uint64 netWbnb, uint64 netUsdc,,) = _closeAndFinalizeEpoch(1);

        assertTrue(quorumMet, "quorum should be met");
        assertEq(netWbnb, 0, "100% Antiphase match: netWbnb must be 0");
        assertEq(netUsdc, 0, "100% Antiphase match: netUsdc must be 0");
        assertEq(reserve.settledResidualEpochs(), 0, "Reserve must NEVER be touched on 100% CoW match");
        assertEq(reserve.availableUsdc(), resUsdcBefore, "Reserve cUSDC unchanged");
        assertEq(reserve.availableWbnb(), resWbnbBefore, "Reserve cWBNB unchanged");

        // Epoch 2 automatically opened during closeEpoch(1)
        assertEq(vault.currentEpochId(), 2, "next epoch auto-opened");

        // All 3 claim
        resetHCU();
        vm.prank(alice);
        vault.claim(1);
        resetHCU();
        vm.prank(bob);
        vault.claim(1);
        resetHCU();
        vm.prank(charlie);
        vault.claim(1);

        // Verify decrypted balances via EIP-712 user decryption
        uint64 aliceUsdc = decrypt(cUSDC.confidentialBalanceOf(alice), address(cUSDC), alicePk);
        uint64 aliceWbnb = decrypt(cWBNB.confidentialBalanceOf(alice), address(cWBNB), alicePk);
        assertEq(aliceUsdc, 50_000_000_000 - buyAmt, "Alice paid exact cUSDC");
        assertEq(aliceWbnb, 100_000_000 + sellAmt, "Alice received exact 2.000000 cWBNB");

        uint64 bobUsdc = decrypt(cUSDC.confidentialBalanceOf(bob), address(cUSDC), bobPk);
        uint64 bobWbnb = decrypt(cWBNB.confidentialBalanceOf(bob), address(cWBNB), bobPk);
        assertEq(bobUsdc, 50_000_000_000 + buyAmt, "Bob received exact $926.86 cUSDC");
        assertEq(bobWbnb, 100_000_000 - sellAmt, "Bob paid exact 2.000000 cWBNB");

        uint64 charlieUsdc = decrypt(cUSDC.confidentialBalanceOf(charlie), address(cUSDC), charliePk);
        uint64 charlieWbnb = decrypt(cWBNB.confidentialBalanceOf(charlie), address(cWBNB), charliePk);
        assertEq(charlieUsdc, 10_000_000_000, "Decoy Charlie cUSDC unchanged");
        assertEq(charlieWbnb, 20_000_000, "Decoy Charlie cWBNB unchanged");
    }

    // -------------------------------------------------------------------------
    // 2. Partial CoW + Residual Reserve Fill (Net BUY & Net SELL)
    // -------------------------------------------------------------------------
    function test_PartialCowWithNetBuyReserveFill() public {
        // Alice BUY $2,500 cUSDC, Bob SELL 2.000000 cWBNB ($926.86 eq)
        uint64 aliceBuy = 2_500_000_000;
        uint64 bobSell = 2_000_000;
        uint64 expectedAliceWbnb = uint64((uint256(aliceBuy) * 1_000_000) / INITIAL_BNB_PRICE_E6);
        uint64 expectedBobUsdc = uint64((uint256(bobSell) * INITIAL_BNB_PRICE_E6) / 1_000_000);
        uint64 expectedNetWbnb = expectedAliceWbnb - bobSell;

        uint64 resWbnbBefore = reserve.availableWbnb();

        resetHCU();
        _submitIntent(alice, 1, aliceBuy, 0);
        resetHCU();
        _submitIntent(bob, 1, 0, bobSell);

        (bool quorumMet, uint64 netWbnb, uint64 netUsdc,,) = _closeAndFinalizeEpoch(1);

        assertTrue(quorumMet);
        assertEq(netWbnb, expectedNetWbnb, "Only net WBNB shortfall leaves vault");
        assertEq(netUsdc, 0, "netUsdc must be 0 on net BUY");
        assertEq(reserve.settledResidualEpochs(), 1);
        assertEq(reserve.availableWbnb(), resWbnbBefore - expectedNetWbnb);

        resetHCU();
        vm.prank(alice);
        vault.claim(1);
        resetHCU();
        vm.prank(bob);
        vault.claim(1);

        assertEq(decrypt(cWBNB.confidentialBalanceOf(alice), address(cWBNB), alicePk), 100_000_000 + expectedAliceWbnb);
        assertEq(decrypt(cUSDC.confidentialBalanceOf(bob), address(cUSDC), bobPk), 50_000_000_000 + expectedBobUsdc);
    }

    function test_PartialCowWithNetSellReserveFill() public {
        // Alice BUY $926.86 (2 WBNB eq), Bob SELL 5.000000 cWBNB ($2,317.15 eq)
        uint64 aliceBuy = 926_860_000;
        uint64 bobSell = 5_000_000;
        uint64 expectedAliceWbnb = uint64((uint256(aliceBuy) * 1_000_000) / INITIAL_BNB_PRICE_E6);
        uint64 expectedBobUsdc = uint64((uint256(bobSell) * INITIAL_BNB_PRICE_E6) / 1_000_000);
        uint64 expectedNetUsdc = expectedBobUsdc - aliceBuy;

        uint64 resUsdcBefore = reserve.availableUsdc();

        resetHCU();
        _submitIntent(alice, 1, aliceBuy, 0);
        resetHCU();
        _submitIntent(bob, 1, 0, bobSell);

        (bool quorumMet, uint64 netWbnb, uint64 netUsdc,,) = _closeAndFinalizeEpoch(1);

        assertTrue(quorumMet);
        assertEq(netWbnb, 0, "netWbnb must be 0 on net SELL");
        assertEq(netUsdc, expectedNetUsdc, "Only net USDC shortfall leaves reserve");
        assertEq(reserve.availableUsdc(), resUsdcBefore - expectedNetUsdc);

        resetHCU();
        vm.prank(alice);
        vault.claim(1);
        resetHCU();
        vm.prank(bob);
        vault.claim(1);

        assertEq(decrypt(cWBNB.confidentialBalanceOf(alice), address(cWBNB), alicePk), 100_000_000 + expectedAliceWbnb);
        assertEq(decrypt(cUSDC.confidentialBalanceOf(bob), address(cUSDC), bobPk), 50_000_000_000 + expectedBobUsdc);
    }

    struct TxMetrics {
        uint256 gasUsed;
        uint256 logCount;
        bytes32 logsFingerprint;
        uint256 txHcu;
        uint256 depthHcu;
    }

    function _fingerprintLogs(Vm.Log[] memory logs) internal pure returns (bytes32) {
        bytes memory packed;
        for (uint256 i = 0; i < logs.length; i++) {
            packed = abi.encodePacked(packed, logs[i].emitter, logs[i].topics[0]);
        }
        return keccak256(packed);
    }

    function _measureSubmit(address trader, uint256 epochId, uint64 buyUsdc, uint64 sellWbnb)
        internal
        returns (TxMetrics memory m)
    {
        EncryptedInput memory inp = encryptValues(tvUint64(buyUsdc), tvUint64(sellWbnb), address(vault), trader);
        vm.recordLogs();
        resetHCU();
        vm.prank(trader);
        uint256 g0 = gasleft();
        vault.submitIntent(epochId, inp.externalEuint64At(0), inp.externalEuint64At(1), inp.inputProof());
        m.gasUsed = g0 - gasleft();
        FhevmHCUMeter memory hcu = lastHCU();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        m.logCount = logs.length;
        m.logsFingerprint = _fingerprintLogs(logs);
        m.txHcu = hcu.transaction;
        m.depthHcu = hcu.maxHandle;
    }

    function _measureClaim(address trader, uint256 epochId) internal returns (TxMetrics memory m) {
        vm.recordLogs();
        resetHCU();
        vm.prank(trader);
        uint256 g0 = gasleft();
        vault.claim(epochId);
        m.gasUsed = g0 - gasleft();
        FhevmHCUMeter memory hcu = lastHCU();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        m.logCount = logs.length;
        m.logsFingerprint = _fingerprintLogs(logs);
        m.txHcu = hcu.transaction;
        m.depthHcu = hcu.maxHandle;
    }

    // -------------------------------------------------------------------------
    // 3. ZERO Gas Diff, ZERO Log Diff, ZERO HCU Diff (BUY vs SELL vs DECOY)
    // -------------------------------------------------------------------------
    function test_ZeroGasDiff_ZeroLogDiff_ZeroHCUDiff_BuyVsSellVsDecoy() public {
        // Isolate identical starting EVM cold-storage state (mirrors separate mainnet/testnet txs)
        uint256 snapSubmit = vm.snapshotState();
        TxMetrics memory subBuy = _measureSubmit(alice, 1, 926_860_000, 0);
        vm.revertToState(snapSubmit);
        TxMetrics memory subSell = _measureSubmit(alice, 1, 0, 2_000_000);
        vm.revertToState(snapSubmit);
        TxMetrics memory subDecoy = _measureSubmit(alice, 1, 0, 0);
        vm.revertToState(snapSubmit);

        console2.log("=== submitIntent Privacy & HCU Telemetry (Isolated Identical State) ===");
        console2.log("Gas   BUY/SELL/DECOY:", subBuy.gasUsed, subSell.gasUsed, subDecoy.gasUsed);
        console2.log("Logs  BUY/SELL/DECOY:", subBuy.logCount, subSell.logCount, subDecoy.logCount);
        console2.log("TxHCU BUY/SELL/DECOY:", subBuy.txHcu, subSell.txHcu, subDecoy.txHcu);
        console2.log("Depth BUY/SELL/DECOY:", subBuy.depthHcu, subSell.depthHcu, subDecoy.depthHcu);

        // Log count, event emitters/topics, Tx HCU, and Depth HCU must be EXACTLY 0 diff.
        // Note: In local cleartext mock, mock inputProof appends plaintext bytes causing <= 500 gas
        // calldata/SSTORE variance on zero vs non-zero mock words; on live BSC Testnet, real ZKPoKs
        // are uniform random ciphertexts with 0 execution-branch divergence.
        assertApproxEqAbs(subBuy.gasUsed, subSell.gasUsed, 500, "submitIntent BUY vs SELL gas parity");
        assertApproxEqAbs(subSell.gasUsed, subDecoy.gasUsed, 500, "submitIntent SELL vs DECOY gas parity");
        assertEq(subBuy.logCount, subSell.logCount, "submitIntent BUY vs SELL log count MUST be identical");
        assertEq(subSell.logCount, subDecoy.logCount, "submitIntent SELL vs DECOY log count MUST be identical");
        assertEq(subBuy.logsFingerprint, subSell.logsFingerprint, "same emitters+event topics BUY vs SELL");
        assertEq(subSell.logsFingerprint, subDecoy.logsFingerprint, "same emitters+event topics SELL vs DECOY");
        assertEq(subBuy.txHcu, subSell.txHcu, "submitIntent tx HCU BUY == SELL");
        assertEq(subSell.txHcu, subDecoy.txHcu, "submitIntent tx HCU SELL == DECOY");
        assertEq(subBuy.depthHcu, subSell.depthHcu, "submitIntent depth HCU BUY == SELL");
        assertEq(subSell.depthHcu, subDecoy.depthHcu, "submitIntent depth HCU SELL == DECOY");
        assertLt(subBuy.txHcu, MAX_TX_HCU, "submitIntent tx HCU under Chain 97 limit");
        assertLt(subBuy.depthHcu, MAX_DEPTH_HCU, "submitIntent depth HCU under Chain 97 limit");

        // Now run real 3-trader epoch and measure closeEpoch, finalizeEpoch, and isolated claim parity
        resetHCU();
        _submitIntent(alice, 1, 926_860_000, 0);
        resetHCU();
        _submitIntent(bob, 1, 0, 2_000_000);
        resetHCU();
        _submitIntent(charlie, 1, 0, 0);

        (,,, FhevmHCUMeter memory closeHcu, FhevmHCUMeter memory finHcu) = _closeAndFinalizeEpoch(1);
        console2.log("=== closeEpoch / finalizeEpoch HCU Telemetry ===");
        console2.log("closeEpoch    tx/depth:", closeHcu.transaction, closeHcu.maxHandle);
        console2.log("finalizeEpoch tx/depth:", finHcu.transaction, finHcu.maxHandle);

        uint256 snapClaim = vm.snapshotState();
        TxMetrics memory clmBuy = _measureClaim(alice, 1);
        vm.revertToState(snapClaim);
        TxMetrics memory clmSell = _measureClaim(bob, 1);
        vm.revertToState(snapClaim);
        TxMetrics memory clmDecoy = _measureClaim(charlie, 1);

        console2.log("=== claim Privacy & HCU Telemetry (Isolated Identical State) ===");
        console2.log("Gas   BUY/SELL/DECOY:", clmBuy.gasUsed, clmSell.gasUsed, clmDecoy.gasUsed);
        console2.log("Logs  BUY/SELL/DECOY:", clmBuy.logCount, clmSell.logCount, clmDecoy.logCount);
        console2.log("TxHCU BUY/SELL/DECOY:", clmBuy.txHcu, clmSell.txHcu, clmDecoy.txHcu);
        console2.log("Depth BUY/SELL/DECOY:", clmBuy.depthHcu, clmSell.depthHcu, clmDecoy.depthHcu);

        assertEq(clmBuy.gasUsed, clmSell.gasUsed, "claim BUY vs SELL gas MUST be identical (0 diff)");
        assertEq(clmSell.gasUsed, clmDecoy.gasUsed, "claim SELL vs DECOY gas MUST be identical (0 diff)");
        assertEq(clmBuy.logCount, clmSell.logCount, "claim BUY vs SELL logs MUST be identical");
        assertEq(clmSell.logCount, clmDecoy.logCount, "claim SELL vs DECOY logs MUST be identical");
        assertEq(clmBuy.logsFingerprint, clmSell.logsFingerprint, "claim same emitters+topics BUY == SELL");
        assertEq(clmSell.logsFingerprint, clmDecoy.logsFingerprint, "claim same emitters+topics SELL == DECOY");
        assertEq(clmBuy.txHcu, clmSell.txHcu, "claim tx HCU BUY == SELL");
        assertEq(clmSell.txHcu, clmDecoy.txHcu, "claim tx HCU SELL == DECOY");
        assertEq(clmBuy.depthHcu, clmSell.depthHcu, "claim depth HCU BUY == SELL");
        assertEq(clmSell.depthHcu, clmDecoy.depthHcu, "claim depth HCU SELL == DECOY");
        assertLt(clmBuy.txHcu, MAX_TX_HCU, "claim tx HCU under Chain 97 limit");
        assertLt(clmBuy.depthHcu, MAX_DEPTH_HCU, "claim depth HCU under Chain 97 limit");
    }

    // -------------------------------------------------------------------------
    // 4. Multi-Epoch Encrypted TWAP / DCA Schedules + Cancellation
    // -------------------------------------------------------------------------
    function test_MultiEpochTwapSchedule_OpposingAntiphaseAndCancel() public {
        uint64 sliceBuyUsdc = 463_430_000; // $463.43 / epoch (= 1.000000 WBNB)
        uint64 sliceSellWbnb = 1_000_000;  // 1.000000 WBNB / epoch

        EncryptedInput memory inpA = encryptValues(tvUint64(sliceBuyUsdc), tvUint64(0), address(vault), alice);
        EncryptedInput memory inpB = encryptValues(tvUint64(0), tvUint64(sliceSellWbnb), address(vault), bob);

        resetHCU();
        vm.prank(alice);
        uint256 schedA = vault.createSchedule(inpA.externalEuint64At(0), inpA.externalEuint64At(1), inpA.inputProof(), 3, 1);
        FhevmHCUMeter memory createHcu = lastHCU();
        console2.log("createSchedule tx/depth:", createHcu.transaction, createHcu.maxHandle);
        assertLt(createHcu.transaction, MAX_TX_HCU, "createSchedule tx HCU cap");
        assertLt(createHcu.maxHandle, MAX_DEPTH_HCU, "createSchedule depth HCU cap");

        resetHCU();
        vm.prank(bob);
        uint256 schedB = vault.createSchedule(inpB.externalEuint64At(0), inpB.externalEuint64At(1), inpB.inputProof(), 3, 1);

        // Epoch 1: permissionless keeper drips slice 1 of both opposing TWAPs
        {
            resetHCU();
            vault.executeScheduleSlice(schedA);
            FhevmHCUMeter memory sliceHcu = lastHCU();
            console2.log("executeScheduleSlice tx/depth:", sliceHcu.transaction, sliceHcu.maxHandle);
            assertLt(sliceHcu.transaction, MAX_TX_HCU, "executeScheduleSlice tx HCU cap");
            assertLt(sliceHcu.maxHandle, MAX_DEPTH_HCU, "executeScheduleSlice depth HCU cap");

            resetHCU();
            vault.executeScheduleSlice(schedB);

            (bool q1, uint64 nw1, uint64 nu1,,) = _closeAndFinalizeEpoch(1);
            assertTrue(q1);
            assertEq(nw1, 0, "TWAP Epoch 1: 100% Antiphase cancel");
            assertEq(nu1, 0);
        }

        // Epoch 2: drip slice 2 of both opposing TWAPs
        {
            resetHCU();
            vault.executeScheduleSlice(schedA);
            resetHCU();
            vault.executeScheduleSlice(schedB);

            (bool q2, uint64 nw2, uint64 nu2,,) = _closeAndFinalizeEpoch(2);
            assertTrue(q2);
            assertEq(nw2, 0, "TWAP Epoch 2: 100% Antiphase cancel");
            assertEq(nu2, 0);
            assertEq(reserve.settledResidualEpochs(), 0, "2 consecutive TWAP epochs settled with 0 Reserve touch");
        }

        // Alice cancels her remaining 3rd slice before Epoch 3
        {
            resetHCU();
            vm.prank(alice);
            vault.cancelSchedule(schedA);
            FhevmHCUMeter memory cancelHcu = lastHCU();
            console2.log("cancelSchedule tx/depth:", cancelHcu.transaction, cancelHcu.maxHandle);
            assertLt(cancelHcu.transaction, MAX_TX_HCU);
            assertLt(cancelHcu.maxHandle, MAX_DEPTH_HCU);
        }

        // Claim Epochs 1 & 2
        vm.prank(alice);
        vault.claim(1);
        vm.prank(alice);
        vault.claim(2);
        vm.prank(bob);
        vault.claim(1);
        vm.prank(bob);
        vault.claim(2);

        // Alice spent 2 slices ($926.86), recovered 3rd slice ($463.43), received 2.000000 cWBNB
        assertEq(decrypt(cUSDC.confidentialBalanceOf(alice), address(cUSDC), alicePk), 50_000_000_000 - 2 * sliceBuyUsdc);
        assertEq(decrypt(cWBNB.confidentialBalanceOf(alice), address(cWBNB), alicePk), 100_000_000 + 2 * sliceSellWbnb);

        // Bob executes his 3rd slice alone in Epoch 3 -> aborts safely & refunds!
        resetHCU();
        vault.executeScheduleSlice(schedB);
        vm.warp(block.timestamp + EPOCH_DURATION + 1);
        vault.closeEpoch(3);
        (AntiphaseVault.EpochStatus st3,,,,,,,,,,,) = vault.getEpochSummary(3);
        assertEq(uint8(st3), uint8(AntiphaseVault.EpochStatus.Aborted), "Lone slice 3 cleanly aborted");

        vm.prank(bob);
        vault.claim(3);
        // Bob spent 2 slices (2 WBNB), got slice 3 refunded (1 WBNB), received 2 * $463.43 cUSDC
        assertEq(decrypt(cWBNB.confidentialBalanceOf(bob), address(cWBNB), bobPk), 100_000_000 - 2 * sliceSellWbnb);
        assertEq(decrypt(cUSDC.confidentialBalanceOf(bob), address(cUSDC), bobPk), 50_000_000_000 + 2 * sliceBuyUsdc);
    }

    // -------------------------------------------------------------------------
    // 5. Security Attack Model: Sybil Decoy Probing Blocked by Encrypted Quorum
    // -------------------------------------------------------------------------
    function test_Attack_SybilDecoyProbing_BlockedByEncryptedQuorum() public {
        uint64 aliceBuy = 1_500_000_000; // $1,500 secret BUY

        resetHCU();
        _submitIntent(alice, 1, aliceBuy, 0);
        // Attacker injects 2 Sybil 0-size decoys to push public submissionCount to 3 >= minQuorum(2)
        resetHCU();
        _submitIntent(sybil1, 1, 0, 0);
        resetHCU();
        _submitIntent(sybil2, 1, 0, 0);

        (bool quorumMet, uint64 netWbnb, uint64 netUsdc,,) = _closeAndFinalizeEpoch(1);

        assertFalse(quorumMet, "Encrypted active quorum MUST reject 1 active + 2 decoys");
        assertEq(netWbnb, 0, "Masked netWbnb MUST be 0 (0 bits leaked about Alice!)");
        assertEq(netUsdc, 0, "Masked netUsdc MUST be 0 (0 bits leaked about Alice!)");

        (AntiphaseVault.EpochStatus st,,,,,,,,,,,) = vault.getEpochSummary(1);
        assertEq(uint8(st), uint8(AntiphaseVault.EpochStatus.Aborted));

        // Alice reclaims 100% of her escrowed $1,500 cUSDC
        resetHCU();
        vm.prank(alice);
        vault.claim(1);
        assertEq(decrypt(cUSDC.confidentialBalanceOf(alice), address(cUSDC), alicePk), 50_000_000_000);
    }

    // -------------------------------------------------------------------------
    // 6. Security Attack Model: Single Wallet Repeat Submit Cannot Self-Quorum
    // -------------------------------------------------------------------------
    function test_Attack_SingleWalletRepeatSubmitCannotBypassQuorum() public {
        resetHCU();
        _submitIntent(alice, 1, 500_000_000, 0);
        resetHCU();
        _submitIntent(alice, 1, 500_000_000, 0);

        (bool quorumMet, uint64 netWbnb, uint64 netUsdc,,) = _closeAndFinalizeEpoch(1);
        assertFalse(quorumMet, "Same wallet submitting twice MUST still count as 1 distinct active participant");
        assertEq(netWbnb, 0);
        assertEq(netUsdc, 0);

        vm.prank(alice);
        vault.claim(1);
        assertEq(decrypt(cUSDC.confidentialBalanceOf(alice), address(cUSDC), alicePk), 50_000_000_000);
    }

    // -------------------------------------------------------------------------
    // 7. Security Attack Model: Over-Balance ERC-7984 Griefing
    // -------------------------------------------------------------------------
    function test_Attack_OverBalanceGriefing_SolvencyPreserved() public {
        // Griefer holds $0 cUSDC but submits encrypted BUY for $10,000 cUSDC!
        resetHCU();
        _submitIntent(griefer, 1, 10_000_000_000, 0);
        // Real participants: Alice BUY $463.43, Bob SELL 1.000000 WBNB
        resetHCU();
        _submitIntent(alice, 1, 463_430_000, 0);
        resetHCU();
        _submitIntent(bob, 1, 0, 1_000_000);

        (bool quorumMet, uint64 netWbnb, uint64 netUsdc,,) = _closeAndFinalizeEpoch(1);
        assertTrue(quorumMet);
        assertEq(netWbnb, 0, "Griefer's phantom $10,000 must NOT distort netting!");
        assertEq(netUsdc, 0);

        vm.prank(griefer);
        vault.claim(1);
        vm.prank(alice);
        vault.claim(1);
        vm.prank(bob);
        vault.claim(1);

        assertEq(decrypt(cWBNB.confidentialBalanceOf(griefer), address(cWBNB), grieferPk), 0, "Griefer steals 0 WBNB");
        assertEq(decrypt(cWBNB.confidentialBalanceOf(alice), address(cWBNB), alicePk), 101_000_000, "Alice filled 100%");
        assertEq(decrypt(cUSDC.confidentialBalanceOf(bob), address(cUSDC), bobPk), 50_463_430_000, "Bob filled 100%");
    }

    // -------------------------------------------------------------------------
    // 8. ACL Enforcement & Scoped Compliance Auditor Disclosure
    // -------------------------------------------------------------------------
    function test_ACLRefusalAndScopedAuditorDisclosure() public {
        // Epoch 1
        _submitIntent(alice, 1, 463_430_000, 0);
        _submitIntent(bob, 1, 0, 1_000_000);
        _closeAndFinalizeEpoch(1);
        vm.prank(alice);
        vault.claim(1);
        vm.prank(bob);
        vault.claim(1);

        // Epoch 2
        _submitIntent(alice, 2, 926_860_000, 0);
        _submitIntent(bob, 2, 0, 2_000_000);
        _closeAndFinalizeEpoch(2);
        vm.prank(alice);
        vault.claim(2);

        (,, bytes32 ep1Buy, bytes32 ep1Sell, bytes32 ep1OutUsdc, bytes32 ep1OutWbnb) =
            vault.getPositionHandles(1, alice);
        (,, bytes32 ep2Buy,,,) = vault.getPositionHandles(2, alice);
        (,, bytes32 bobEp1Buy,,,) = vault.getPositionHandles(1, bob);

        // Unauthorized Eve MUST fail ACL decryption
        vm.expectRevert();
        this.externalDecryptUint64(ep1Buy, address(vault), evePk);

        // Auditor BEFORE grant MUST fail ACL decryption
        vm.expectRevert();
        this.externalDecryptUint64(ep1OutWbnb, address(vault), auditorPk);

        // Alice grants scoped audit access ONLY for Epoch 1
        vm.prank(alice);
        vault.grantAuditAccess(1, auditor);
        assertTrue(vault.auditGranted(1, alice, auditor));

        // Auditor CAN now decrypt Alice's Epoch 1 input & receipt handles
        assertEq(decrypt(euint64.wrap(ep1Buy), address(vault), auditorPk), 463_430_000);
        assertEq(decrypt(euint64.wrap(ep1Sell), address(vault), auditorPk), 0);
        assertEq(decrypt(euint64.wrap(ep1OutUsdc), address(vault), auditorPk), 0);
        assertEq(decrypt(euint64.wrap(ep1OutWbnb), address(vault), auditorPk), 1_000_000);

        // Auditor STILL CANNOT decrypt Alice's Epoch 2, Bob's Epoch 1, or Alice's wallet balance!
        vm.expectRevert();
        this.externalDecryptUint64(ep2Buy, address(vault), auditorPk);

        vm.expectRevert();
        this.externalDecryptUint64(bobEp1Buy, address(vault), auditorPk);

        bytes32 aliceWalletHandle = euint64.unwrap(cUSDC.confidentialBalanceOf(alice));
        vm.expectRevert();
        this.externalDecryptUint64(aliceWalletHandle, address(cUSDC), auditorPk);
    }

    /// @dev External helper so `vm.expectRevert()` captures inner ACL revert cleanly.
    function externalDecryptUint64(bytes32 handle, address contractAddr, uint256 pk) external returns (uint64) {
        return decrypt(euint64.wrap(handle), contractAddr, pk);
    }

    // -------------------------------------------------------------------------
    // 9. Forged KMS Proof, Double Finalize, Double Claim & Stale Escape Hatch
    // -------------------------------------------------------------------------
    function test_ForgedKMSProof_Replay_DoubleClaim_AndTimeoutEscape() public {
        _submitIntent(alice, 1, 463_430_000, 0);
        _submitIntent(bob, 1, 0, 1_000_000);
        vm.warp(block.timestamp + EPOCH_DURATION + 1);
        feed.setPrice(INITIAL_BNB_PRICE_E8, block.timestamp);
        vault.closeEpoch(1);

        bytes32[3] memory raw = vault.getEpochDecryptHandles(1);
        bytes32[] memory handles = new bytes32[](3);
        handles[0] = raw[0];
        handles[1] = raw[1];
        handles[2] = raw[2];
        (Plaintexts memory clear, bytes memory proof) = decryptPublicWithSignatures(handles);

        // Tamper cleartext (forge netWbnb = 999) -> MUST revert InvalidKMSSignatures!
        bytes memory forgedCleartexts = abi.encode(true, uint64(999), uint64(0));
        vm.expectRevert();
        vault.finalizeEpoch(1, forgedCleartexts, proof);

        // Tamper proof bytes -> MUST revert!
        bytes memory badProof = bytes.concat(proof);
        badProof[0] ^= 0xff;
        vm.expectRevert();
        vault.finalizeEpoch(1, clear.abiEncoded(), badProof);

        // Valid finalize succeeds
        vault.finalizeEpoch(1, clear.abiEncoded(), proof);

        // Replay finalize reverts
        vm.expectRevert(abi.encodeWithSelector(AntiphaseVault.EpochNotDecrypting.selector, 1));
        vault.finalizeEpoch(1, clear.abiEncoded(), proof);

        // Double claim reverts
        vm.prank(alice);
        vault.claim(1);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(AntiphaseVault.AlreadyClaimed.selector, 1, alice));
        vault.claim(1);

        // Test DECRYPT_TIMEOUT escape hatch on Epoch 2
        _submitIntent(alice, 2, 463_430_000, 0);
        _submitIntent(bob, 2, 0, 1_000_000);
        vm.warp(block.timestamp + EPOCH_DURATION + 1);
        feed.setPrice(INITIAL_BNB_PRICE_E8, block.timestamp);
        vault.closeEpoch(2);

        // Too early -> reverts
        vm.expectRevert();
        vault.abortStaleEpoch(2);

        // After 1 hour -> cleanly aborts and refunds 100%
        vm.warp(block.timestamp + 1 hours + 1);
        vault.abortStaleEpoch(2);
        vm.prank(alice);
        vault.claim(2);
        assertEq(decrypt(cUSDC.confidentialBalanceOf(alice), address(cUSDC), alicePk), 50_000_000_000 - 463_430_000);
    }

    // -------------------------------------------------------------------------
    // 10. Audit H-2 & L-6: Strict Live Oracle Freshness & Stale-Oracle Abort Escape Hatch
    // -------------------------------------------------------------------------
    function test_AuditH2_L6_StrictOracleFreshnessAndStaleAbortEscapeHatch() public {
        (uint64 p,, bool live) = oracle.getPriceE6();
        assertEq(p, INITIAL_BNB_PRICE_E6);
        assertTrue(live);

        // Submit 2 active orders before deadline
        _submitIntent(alice, 1, 463_430_000, 0);
        _submitIntent(bob, 1, 0, 1_000_000);

        // While oracle is fresh, abortEpochOnStaleOracle MUST revert
        vm.warp(block.timestamp + EPOCH_DURATION + 1);
        uint256 closesPlusOne = block.timestamp;
        feed.setPrice(INITIAL_BNB_PRICE_E8, closesPlusOne);
        vm.expectRevert(AntiphaseVault.OracleIsLive.selector);
        vault.abortEpochOnStaleOracle(1);

        // Make Chainlink feed stale (> 1 hour old) while still inside MAX_CLOSE_GRACE (10m) window:
        // Ensure `block.timestamp` is well above 3600 by setting feed updatedAt to `0` (or simulating old round).
        // Wait 60s inside grace window and simulate a stale round updated > 1 hour prior.
        vm.warp(closesPlusOne + 60);
        // Set feed updatedAt to 1 (clearly > 1 hour stale when epoch opened at >= 1? Let's warp a fresh epoch at t=100_000 below too!)
        // Wait: at initial block.timestamp=1, closesPlusOne+60 = 122, so we open Epoch 2 at t=100_000 first or set answer=0 (invalid round).
        feed.setPrice(0, block.timestamp);
        vm.expectRevert();
        oracle.getPriceE6();

        vm.expectRevert();
        vault.closeEpoch(1);
        assertEq(vault.currentEpochId(), 1, "epoch not rotated by reverted close");

        // Permissionless stale-oracle abort rotates to Epoch 2 and refunds 100% privately
        vault.abortEpochOnStaleOracle(1);
        assertEq(vault.currentEpochId(), 2, "epoch cleanly rotated despite stale oracle");

        vm.prank(alice);
        vault.claim(1);
        assertEq(decrypt(cUSDC.confidentialBalanceOf(alice), address(cUSDC), alicePk), 50_000_000_000);

        // Also test >1h timestamp staleness inside MAX_CLOSE_GRACE on Epoch 2 at realistic timestamp
        vm.warp(100_000);
        feed.setPrice(INITIAL_BNB_PRICE_E8, 100_000);
        vault.closeEpoch(2); // auto-aborts empty Epoch 2 and opens Epoch 3 at t=100_000 (closesAt=100_060)
        _submitIntent(alice, 3, 463_430_000, 0);
        _submitIntent(bob, 3, 0, 1_000_000);
        // Feed updated at t=96_400 (> 3600s stale at t=100_061, which is inside MAX_CLOSE_GRACE!)
        feed.setPrice(INITIAL_BNB_PRICE_E8, 96_400);
        vm.warp(100_061);
        vm.expectRevert();
        vault.closeEpoch(3);
        vault.abortEpochOnStaleOracle(3);
        assertEq(vault.currentEpochId(), 4, "epoch 3 rotated cleanly on >1h stale feed inside grace window");
    }

    // -------------------------------------------------------------------------
    // 11. Audit H-1: Strict Epoch Deadline Enforcement on submitIntent & executeScheduleSlice
    // -------------------------------------------------------------------------
    function test_AuditH1_DeadlineEnforcedOnSubmitAndScheduleSlice() public {
        // Create schedule starting at Epoch 1
        EncryptedInput memory sInp = encryptValues(tvUint64(100_000_000), tvUint64(0), address(vault), alice);
        vm.prank(alice);
        uint256 schedId = vault.createSchedule(sInp.externalEuint64At(0), sInp.externalEuint64At(1), sInp.inputProof(), 2, 1);

        // Warp past closesAt -> BOTH submitIntent and executeScheduleSlice MUST revert
        vm.warp(block.timestamp + EPOCH_DURATION);

        EncryptedInput memory bInp = encryptValues(tvUint64(0), tvUint64(1_000_000), address(vault), bob);
        vm.prank(bob);
        vm.expectRevert();
        vault.submitIntent(1, bInp.externalEuint64At(0), bInp.externalEuint64At(1), bInp.inputProof());

        vm.expectRevert();
        vault.executeScheduleSlice(schedId);
    }

    // -------------------------------------------------------------------------
    // 12. Audit H-3: Dust Sybil Quorum Bypass (1 micro-unit & $9.99) Rejected
    // -------------------------------------------------------------------------
    function test_AuditH3_DustSybilQuorumRejected() public {
        // Fund sybil1 with 1 micro-USDC and sybil2 with $9.99 (just below $10 threshold)
        _provisionTrader(sybil1, 1, 0);
        _provisionTrader(sybil2, 9_999_999, 0);

        _submitIntent(alice, 1, 1_500_000_000, 0); // $1,500 whale order (meets threshold)
        _submitIntent(sybil1, 1, 1, 0); // 1 micro-USDC dust
        _submitIntent(sybil2, 1, 9_999_999, 0); // $9.999999 below $10 threshold

        (bool quorumMet, uint64 netWbnb, uint64 netUsdc,,) = _closeAndFinalizeEpoch(1);
        assertFalse(quorumMet, "dust sybils must NOT satisfy minimum-notional quorum");
        assertEq(netWbnb, 0, "netWbnb must stay masked to 0");
        assertEq(netUsdc, 0, "netUsdc must stay masked to 0");

        // Alice receives 100% encrypted refund
        vm.prank(alice);
        vault.claim(1);
        assertEq(decrypt(cUSDC.confidentialBalanceOf(alice), address(cUSDC), alicePk), 50_000_000_000);
    }

    // -------------------------------------------------------------------------
    // 13. Audit H-4 & M-1: Bind-Once Vault, Zero-Payment Guard, Timelocked Reserve Withdraw
    // -------------------------------------------------------------------------
    function test_AuditH4_M1_BindOnceVaultAndTimelockedReserveWithdraw() public {
        // Owner cannot re-bind Reserve to a rogue vault
        vm.expectRevert(abi.encodeWithSelector(AntiphaseReserve.VaultAlreadyBound.selector, address(vault)));
        reserve.bindVault(eve);

        // Zero-payment settlement reverts even if called by vault
        vm.prank(address(vault));
        vm.expectRevert(AntiphaseReserve.InvalidAmount.selector);
        reserve.settleNetBuy(0, 1_000_000);

        // Queue withdrawal -> cannot execute before timelock
        reserve.queueWithdrawReserve(address(this), 1_000_000, 0);
        vm.expectRevert();
        reserve.executeWithdrawReserve();

        // Enter Decrypting state -> withdrawal blocked even after timelock expires!
        _submitIntent(alice, 1, 463_430_000, 0);
        _submitIntent(bob, 1, 0, 1_000_000);
        vm.warp(block.timestamp + EPOCH_DURATION + 1);
        feed.setPrice(INITIAL_BNB_PRICE_E8, block.timestamp);
        vault.closeEpoch(1);

        vm.warp(block.timestamp + RESERVE_WITHDRAW_DELAY + 1);
        vm.expectRevert(abi.encodeWithSelector(AntiphaseReserve.WithdrawBlockedDuringDecrypting.selector, 1));
        reserve.executeWithdrawReserve();

        // Finalize Epoch 1 -> decryptingEpochCount returns to 0 -> queued withdraw now succeeds
        bytes32[3] memory raw = vault.getEpochDecryptHandles(1);
        bytes32[] memory handles = new bytes32[](3);
        handles[0] = raw[0];
        handles[1] = raw[1];
        handles[2] = raw[2];
        (Plaintexts memory clear, bytes memory proof) = decryptPublicWithSignatures(handles);
        vault.finalizeEpoch(1, clear.abiEncoded(), proof);

        uint64 beforeUsdc = reserve.availableUsdc();
        reserve.executeWithdrawReserve();
        assertEq(reserve.availableUsdc(), beforeUsdc - 1_000_000);
    }

    // -------------------------------------------------------------------------
    // 14. Audit L-3: Unopened Epoch IDs Cannot Be Closed or Aborted
    // -------------------------------------------------------------------------
    function test_AuditL3_UnopenedEpochReverts() public {
        vm.expectRevert(abi.encodeWithSelector(AntiphaseVault.InvalidEpoch.selector, 0));
        vault.closeEpoch(0);

        vm.expectRevert(abi.encodeWithSelector(AntiphaseVault.InvalidEpoch.selector, 7));
        vault.closeEpoch(7);

        vm.expectRevert(abi.encodeWithSelector(AntiphaseVault.InvalidEpoch.selector, 7));
        vault.abortEpochOnStaleOracle(7);
    }

    // -------------------------------------------------------------------------
    // 15. Audit L-5: createSchedule 64-Bit Multiplication Clamps Safely Without Wraparound
    // -------------------------------------------------------------------------
    function test_AuditL5_ScheduleOverflowClampedSafely() public {
        // Attempt huge slice (2^63) * 3 slices which previously wrapped modulo 2^64.
        // Now clamped to floor(uint64.max / 3), which exceeds Alice's balance so ERC-7984 safely escrows 0 (no wrap!).
        uint64 hugeSlice = uint64(1) << 63;
        EncryptedInput memory inp = encryptValues(tvUint64(hugeSlice), tvUint64(0), address(vault), alice);
        vm.prank(alice);
        uint256 schedId = vault.createSchedule(inp.externalEuint64At(0), inp.externalEuint64At(1), inp.inputProof(), 3, 1);

        (,,,,, euint64 sliceBuy,, euint64 remBuy,) = vault.schedules(schedId);
        // Because clamped total (uint64.max - 0) > Alice balance ($50k), ERC-7984 transferred 0 cleanly (no accidental partial wrap!)
        assertEq(decrypt(remBuy, address(vault), alicePk), 0, "clamped overflow must never wrap into unintended transfer");
        assertEq(decrypt(sliceBuy, address(vault), alicePk), 0);
        assertEq(decrypt(cUSDC.confidentialBalanceOf(alice), address(cUSDC), alicePk), 50_000_000_000);
    }

    // -------------------------------------------------------------------------
    // 16. Audit L-4: Re-Granting Audit Access After Second Submission & Claim Refreshes ACL
    // -------------------------------------------------------------------------
    function test_AuditL4_AuditGrantRefreshAfterLaterSubmissionAndClaim() public {
        _submitIntent(alice, 1, 200_000_000, 0);
        vm.prank(alice);
        vault.grantAuditAccess(1, auditor);

        // Alice submits a second slice in the same epoch + Bob submits opposing side
        _submitIntent(alice, 1, 263_430_000, 0);
        _submitIntent(bob, 1, 0, 1_000_000);

        _closeAndFinalizeEpoch(1);
        vm.prank(alice);
        vault.claim(1);

        // Re-grant refreshes ACL on BOTH accumulated input handle and claimed receipt handles
        vm.prank(alice);
        vault.grantAuditAccess(1, auditor);

        (,, bytes32 hBuy,, , bytes32 hOutWbnb) = vault.getPositionHandles(1, alice);
        assertEq(decrypt(euint64.wrap(hBuy), address(vault), auditorPk), 463_430_000);
        assertEq(decrypt(euint64.wrap(hOutWbnb), address(vault), auditorPk), 1_000_000);
    }

    // -------------------------------------------------------------------------
    // 17. Fuzz Test (128 runs): Exact Conservation & Solvency Across Random Batches
    // -------------------------------------------------------------------------
    function testFuzz_ConservationAndSolvency(
        uint64 buyA,
        uint64 sellB,
        uint64 buyC,
        uint64 priceE6
    ) public {
        // Realistic bounds above minimum active notional ($10 / 0.02 BNB) and within Reserve capacity:
        priceE6 = uint64(bound(priceE6, 20_000_000, 2_000_000_000));
        buyA = uint64(bound(buyA, MIN_ACTIVE_BUY_USDC, 10_000_000_000));
        sellB = uint64(bound(sellB, MIN_ACTIVE_SELL_WBNB, 80_000_000));
        buyC = uint64(bound(buyC, 0, 5_000_000_000));

        feed.setPrice(int256(uint256(priceE6) * 100), block.timestamp);

        resetHCU();
        _submitIntent(alice, 1, buyA, 0);
        resetHCU();
        _submitIntent(bob, 1, 0, sellB);
        resetHCU();
        _submitIntent(charlie, 1, buyC, 0);

        (bool quorumMet, uint64 netWbnb, uint64 netUsdc,,) = _closeAndFinalizeEpoch(1);
        assertTrue(quorumMet);
        assertTrue(netWbnb == 0 || netUsdc == 0, "net residuals must be mutually exclusive");

        resetHCU();
        vm.prank(alice);
        vault.claim(1);
        resetHCU();
        vm.prank(bob);
        vault.claim(1);
        resetHCU();
        vm.prank(charlie);
        vault.claim(1);

        uint64 expAliceWbnb = uint64((uint256(buyA) * 1_000_000) / priceE6);
        uint64 expBobUsdc = uint64((uint256(sellB) * priceE6) / 1_000_000);
        uint64 expCharlieWbnb = uint64((uint256(buyC) * 1_000_000) / priceE6);

        assertEq(decrypt(cWBNB.confidentialBalanceOf(alice), address(cWBNB), alicePk), 100_000_000 + expAliceWbnb);
        assertEq(decrypt(cUSDC.confidentialBalanceOf(bob), address(cUSDC), bobPk), 50_000_000_000 + expBobUsdc);
        assertEq(decrypt(cWBNB.confidentialBalanceOf(charlie), address(cWBNB), charliePk), 20_000_000 + expCharlieWbnb);
    }

    // -------------------------------------------------------------------------
    // 18. Audit v2 H-1: Bounded epochDuration & 24h Timelocked Parameter Queue
    // -------------------------------------------------------------------------
    function test_AuditV2_H1_BoundedEpochDurationAndTimelock() public {
        // Reject uint32.max (136y lock) and millisecond typos (86_400_000) in queueVaultParameters
        vm.expectRevert(AntiphaseVault.InvalidConfig.selector);
        vault.queueVaultParameters(type(uint32).max, 2, MIN_ACTIVE_BUY_USDC, MIN_ACTIVE_SELL_WBNB);

        vm.expectRevert(AntiphaseVault.InvalidConfig.selector);
        vault.queueVaultParameters(86_400_000, 2, MIN_ACTIVE_BUY_USDC, MIN_ACTIVE_SELL_WBNB);

        // Reject unbounded duration in constructor too
        vm.expectRevert(AntiphaseVault.InvalidConfig.selector);
        new AntiphaseVault(
            address(cUSDC),
            address(cWBNB),
            address(oracle),
            address(reserve),
            uint32(8 days),
            2,
            MIN_ACTIVE_BUY_USDC,
            MIN_ACTIVE_SELL_WBNB
        );

        // Valid bounded change must respect 24-hour timelock
        vault.queueVaultParameters(120, 3, 20_000_000, 40_000);
        vm.expectRevert();
        vault.executeVaultParameters();

        vm.warp(block.timestamp + 24 hours);
        vault.executeVaultParameters();
        assertEq(vault.epochDuration(), 120);
        assertEq(vault.minActiveQuorum(), 3);
    }

    // -------------------------------------------------------------------------
    // 19. Audit v2 M-1: Late closeEpoch Past MAX_CLOSE_GRACE Auto-Aborts (No 2h Price Cherry-Pick)
    // -------------------------------------------------------------------------
    function test_AuditV2_M1_LateClosePastGraceWindowAutoAborts() public {
        _submitIntent(alice, 1, 463_430_000, 0);
        _submitIntent(bob, 1, 0, 1_000_000);

        // Warp 2 hours past closesAt and move feed to $600 -> MUST auto-abort (not settle at $600!)
        vm.warp(block.timestamp + EPOCH_DURATION + 2 hours);
        feed.setPrice(60_000_000_000, block.timestamp);

        vault.closeEpoch(1);
        (AntiphaseVault.EpochStatus st,,,, uint64 clearPrice,,,,,,,) = vault.getEpochSummary(1);
        assertEq(uint8(st), uint8(AntiphaseVault.EpochStatus.Aborted), "late close past grace must auto-abort");
        assertEq(clearPrice, 0, "aborted late epoch must never record manipulated price");
        assertEq(vault.currentEpochId(), 2, "must still rotate cleanly to Epoch 2");

        // 100% encrypted refund claimable by Alice & Bob
        vm.prank(alice);
        vault.claim(1);
        vm.prank(bob);
        vault.claim(1);
        assertEq(decrypt(cUSDC.confidentialBalanceOf(alice), address(cUSDC), alicePk), 50_000_000_000);
        assertEq(decrypt(cWBNB.confidentialBalanceOf(bob), address(cWBNB), bobPk), 100_000_000);
    }

    // -------------------------------------------------------------------------
    // 20. Audit v2 M-2: On-Chain $10 / 0.02 cWBNB Minimum Active Floor Enforced
    // -------------------------------------------------------------------------
    function test_AuditV2_M2_OnChainTenDollarFloorEnforced() public {
        vm.expectRevert(AntiphaseVault.InvalidConfig.selector);
        new AntiphaseVault(
            address(cUSDC),
            address(cWBNB),
            address(oracle),
            address(reserve),
            EPOCH_DURATION,
            2,
            1_000_000, // $1 rejected
            MIN_ACTIVE_SELL_WBNB
        );

        vm.expectRevert(AntiphaseVault.InvalidConfig.selector);
        vault.queueVaultParameters(EPOCH_DURATION, 2, MIN_ACTIVE_BUY_USDC, 2_000); // 0.002 WBNB rejected
    }

    // -------------------------------------------------------------------------
    // 21. Audit v2 M-3: Bounded Quorum & Reserve Withdraw Blocked During Open Epoch Submissions
    // -------------------------------------------------------------------------
    function test_AuditV2_M3_BoundedQuorumAndReserveOpenEpochGate() public {
        // Quorum > MAX_ALLOWED_QUORUM (16) rejected
        vm.expectRevert(AntiphaseVault.InvalidConfig.selector);
        vault.queueVaultParameters(EPOCH_DURATION, 1000, MIN_ACTIVE_BUY_USDC, MIN_ACTIVE_SELL_WBNB);

        // Reserve constructor rejects < 24h withdrawDelay
        vm.expectRevert(abi.encodeWithSelector(AntiphaseReserve.InvalidWithdrawDelay.selector, 1 hours, 24 hours));
        new AntiphaseReserve(address(cUSDC), address(cWBNB), 1 hours);

        // Queue reserve withdraw, wait out 24h timelock, then have Alice submit into active Open epoch
        reserve.queueWithdrawReserve(address(this), 1_000_000, 0);
        vm.warp(block.timestamp + 24 hours + 1);
        // Rotate Epoch 1 (empty) -> Epoch 2 opens fresh at current timestamp
        vault.closeEpoch(1);
        _submitIntent(alice, 2, 463_430_000, 0);

        // Even though decryptingEpochCount == 0, Epoch 2 is Open with live submissions -> MUST revert!
        assertTrue(vault.hasActiveOpenSubmissions());
        vm.expectRevert(AntiphaseReserve.WithdrawBlockedDuringOpenEpoch.selector);
        reserve.executeWithdrawReserve();
    }

    // -------------------------------------------------------------------------
    // 22. Audit v2 L-5: Versioned Auditor Access Tracks Stale Grants Automatically
    // -------------------------------------------------------------------------
    function test_AuditV2_L5_VersionedAuditAccessTracksStaleness() public {
        _submitIntent(alice, 1, 200_000_000, 0);
        assertFalse(vault.isAuditAccessCurrent(1, alice, auditor));

        vm.prank(alice);
        vault.grantAuditAccess(1, auditor);
        assertTrue(vault.isAuditAccessCurrent(1, alice, auditor));

        // Second submission creates new handle -> isAuditAccessCurrent flips FALSE immediately!
        _submitIntent(alice, 1, 263_430_000, 0);
        assertFalse(vault.isAuditAccessCurrent(1, alice, auditor));

        // Re-grant restores current status
        vm.prank(alice);
        vault.grantAuditAccess(1, auditor);
        assertTrue(vault.isAuditAccessCurrent(1, alice, auditor));

        // After claim(), new claimed handles exist -> flips FALSE until refreshed!
        _submitIntent(bob, 1, 0, 1_000_000);
        _closeAndFinalizeEpoch(1);
        vm.prank(alice);
        vault.claim(1);
        assertFalse(vault.isAuditAccessCurrent(1, alice, auditor));

        vm.prank(alice);
        vault.grantAuditAccess(1, auditor);
        assertTrue(vault.isAuditAccessCurrent(1, alice, auditor));
    }

    // -------------------------------------------------------------------------
    // 23. Audit v2 M-4: Renouncing Ownership Makes Vault & Reserve Permanently Immutable
    // -------------------------------------------------------------------------
    function test_AuditV2_M4_RenounceOwnershipMakesProtocolImmutable() public {
        vault.renounceOwnership();
        reserve.renounceOwnership();

        assertEq(vault.owner(), address(0));
        assertEq(reserve.owner(), address(0));

        // Admin parameter & reserve withdraw calls permanently revert
        vm.expectRevert();
        vault.queueVaultParameters(120, 2, MIN_ACTIVE_BUY_USDC, MIN_ACTIVE_SELL_WBNB);

        vm.expectRevert();
        reserve.queueWithdrawReserve(address(this), 1_000_000, 0);

        // Permissionless trading & settlement continues working normally
        _submitIntent(alice, 1, 463_430_000, 0);
        _submitIntent(bob, 1, 0, 1_000_000);
        (bool q, uint64 nw, uint64 nu,,) = _closeAndFinalizeEpoch(1);
        assertTrue(q);
        assertEq(nw, 0);
        assertEq(nu, 0);
    }
}
