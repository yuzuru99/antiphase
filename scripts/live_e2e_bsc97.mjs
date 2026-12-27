#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  parseEther,
  formatEther,
} from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { bscTestnet as viemBscTestnet } from "viem/chains";
import { ZamaSDK, memoryStorage } from "@zama-fhe/sdk";
import { createConfig } from "@zama-fhe/sdk/viem";
import { bscTestnet as zamaBscTestnet } from "@zama-fhe/sdk/chains";
import { node as zamaNodeRelayer } from "@zama-fhe/sdk/node";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const RPC_URL = process.env.BSC_TESTNET_RPC || "https://data-seed-prebsc-1-s1.bnbchain.org:8545";
const BURNER_PATH = process.env.BURNER_PATH || "";
const DEPLOY_PATH = path.join(ROOT, "deployments", "bsc-testnet.json");
const PROOF_OUT_PATH = path.join(ROOT, "deployments", "bsc-testnet-e2e-proof.json");
const WEB_PROOF_OUT_PATH = path.join(ROOT, "web", "public", "data", "bsc-testnet-e2e-proof.json");
const TX_GAS_PRICE = 1_500_000_000n;
const THIRTY_DAYS_SEC = 30 * 24 * 60 * 60;

const ERC20_ABI = parseAbi([
  "function mint(address to, uint256 amount) external",
  "function approve(address spender, uint256 amount) external returns (bool)",
  "function balanceOf(address account) external view returns (uint256)",
]);

const WRAPPER_ABI = parseAbi([
  "function wrap(address to, uint256 amount) external returns (bytes32)",
  "function setOperator(address operator, uint48 until) external",
  "function confidentialBalanceOf(address account) external view returns (bytes32)",
]);

const ORACLE_ABI = parseAbi([
  "function getPriceE6() external view returns (uint64 priceE6, uint256 updatedAt, bool isChainlinkLive)",
]);

const RESERVE_ABI = parseAbi([
  "function availableUsdc() external view returns (uint64)",
  "function availableWbnb() external view returns (uint64)",
  "function settledResidualEpochs() external view returns (uint256)",
]);

const VAULT_ABI = parseAbi([
  "function currentEpochId() external view returns (uint256)",
  "function epochDuration() external view returns (uint32)",
  "function getEpochSummary(uint256) external view returns (uint8 status, uint48 openedAt, uint48 closesAt, uint48 closedAt, uint64 clearingPriceE6, uint32 submissionCount, uint32 epochMinQuorum, bool quorumMet, uint64 clearedNetWbnb, uint64 clearedNetUsdc, uint64 reserveUsdcPaid, uint64 reserveWbnbPaid)",
  "function submitIntent(uint256 epochId, bytes32 encBuyUsdc, bytes32 encSellWbnb, bytes inputProof) external",
  "function closeEpoch(uint256 epochId) external",
  "function finalizeEpoch(uint256 epochId, bytes abiEncodedCleartexts, bytes decryptionProof) external",
  "function claim(uint256 epochId) external",
  "function grantAuditAccess(uint256 epochId, address auditor) external",
  "function getEpochDecryptHandles(uint256 epochId) external view returns (bytes32[3])",
  "function getPositionHandles(uint256 epochId, address trader) external view returns (bool initialized, bool claimed, bytes32 buyUsdcHandle, bytes32 sellWbnbHandle, bytes32 claimedUsdcHandle, bytes32 claimedWbnbHandle)",
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function assert(cond, msg) {
  if (!cond) throw new Error(`E2E ASSERTION FAILED: ${msg}`);
}

function makePublicClient() {
  return createPublicClient({
    chain: viemBscTestnet,
    transport: http(RPC_URL, { retryCount: 4, retryDelay: 1000 }),
  });
}

function makeWalletClient(account) {
  return createWalletClient({
    account,
    chain: viemBscTestnet,
    transport: http(RPC_URL, { retryCount: 4, retryDelay: 1000 }),
  });
}

function makeZamaSdk(publicClient, walletClient) {
  const cfg = createConfig({
    chains: [zamaBscTestnet],
    publicClient,
    walletClient,
    relayers: {
      [zamaBscTestnet.id]: zamaNodeRelayer({ timeout: 180_000 }),
    },
    storage: memoryStorage,
  });
  return new ZamaSDK(cfg);
}

async function sendAndWait(publicClient, walletClient, params) {
  const hash = await walletClient.writeContract({ gasPrice: TX_GAS_PRICE, ...params });
  const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 1 });
  if (receipt.status !== "success") {
    throw new Error(`Tx reverted: ${hash}`);
  }
  return receipt;
}

async function sendNativeAndWait(publicClient, walletClient, to, value) {
  const hash = await walletClient.sendTransaction({ to, value, gasPrice: TX_GAS_PRICE });
  const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 1 });
  if (receipt.status !== "success") throw new Error(`Native transfer reverted: ${hash}`);
  return receipt;
}

async function sweepBack(publicClient, walletClient, toAddr) {
  try {
    const bal = await publicClient.getBalance({ address: walletClient.account.address });
    const fee = 21_000n * TX_GAS_PRICE;
    if (bal > fee + parseEther("0.0002")) {
      const hash = await walletClient.sendTransaction({
        to: toAddr,
        value: bal - fee,
        gas: 21_000n,
        gasPrice: TX_GAS_PRICE,
      });
      await publicClient.waitForTransactionReceipt({ hash, confirmations: 1 });
    }
  } catch {
    // Non-fatal sweep failure
  }
}

async function waitForEpochCloseTime(publicClient, vaultAddr, epochId) {
  const ep = await publicClient.readContract({
    address: vaultAddr,
    abi: VAULT_ABI,
    functionName: "getEpochSummary",
    args: [BigInt(epochId)],
  });
  const closesAt = Number(ep[2]);
  while (true) {
    const blk = await publicClient.getBlock();
    const now = Number(blk.timestamp);
    if (now >= closesAt + 2) break;
    const waitSec = Math.min(closesAt + 3 - now, 12);
    console.log(`  waiting ${waitSec}s for epoch #${epochId} close (chain=${now}, closesAt=${closesAt})...`);
    await sleep(waitSec * 1000);
  }
}

async function ensureFreshOpenEpoch(publicClient, deployerWc, vaultAddr, minRemainingSec = 45) {
  let currId = Number(await publicClient.readContract({ address: vaultAddr, abi: VAULT_ABI, functionName: "currentEpochId" }));
  const sum = await publicClient.readContract({ address: vaultAddr, abi: VAULT_ABI, functionName: "getEpochSummary", args: [BigInt(currId)] });
  const blk = await publicClient.getBlock();
  const rem = Number(sum[2]) - Number(blk.timestamp);
  if (rem < minRemainingSec) {
    console.log(`  Epoch #${currId} has ${rem}s remaining (<${minRemainingSec}s); rotating to fresh epoch...`);
    await waitForEpochCloseTime(publicClient, vaultAddr, currId);
    await sendAndWait(publicClient, deployerWc, {
      address: vaultAddr,
      abi: VAULT_ABI,
      functionName: "closeEpoch",
      args: [BigInt(currId)],
    });
    currId = Number(await publicClient.readContract({ address: vaultAddr, abi: VAULT_ABI, functionName: "currentEpochId" }));
  }
  return currId;
}

async function decryptPublicWithRetry(sdk, handles, maxAttempts = 10) {
  const t0 = Date.now();
  for (let i = 1; i <= maxAttempts; i++) {
    try {
      const res = await sdk.decryption.decryptPublicValues(handles);
      return { res, latencyMs: Date.now() - t0 };
    } catch (err) {
      if (i === maxAttempts) throw err;
      console.log(`  [KMS poll ${i}/${maxAttempts}] waiting 4s (${err.message?.slice(0, 80)})...`);
      await sleep(4000);
    }
  }
}

async function decryptUserWithRetry(sdk, items, maxAttempts = 6) {
  for (let i = 1; i <= maxAttempts; i++) {
    try {
      return await sdk.decryption.decryptValues(items);
    } catch (err) {
      if (i === maxAttempts) throw err;
      console.log(`  [User decrypt poll ${i}/${maxAttempts}] waiting 3s (${err.message?.slice(0, 80)})...`);
      await sleep(3000);
    }
  }
}

async function provisionWallet(publicClient, walletClient, deploy, usdcAmt, wbnbAmt, operatorUntil) {
  const addr = walletClient.account.address;
  if (usdcAmt > 0n) {
    await sendAndWait(publicClient, walletClient, { address: deploy.usdcMock, abi: ERC20_ABI, functionName: "mint", args: [addr, usdcAmt] });
    await sendAndWait(publicClient, walletClient, { address: deploy.usdcMock, abi: ERC20_ABI, functionName: "approve", args: [deploy.cUSDC, usdcAmt] });
  }
  await sendAndWait(publicClient, walletClient, { address: deploy.cUSDC, abi: WRAPPER_ABI, functionName: "wrap", args: [addr, usdcAmt] });

  if (wbnbAmt > 0n) {
    await sendAndWait(publicClient, walletClient, { address: deploy.wbnbMock, abi: ERC20_ABI, functionName: "mint", args: [addr, wbnbAmt] });
    await sendAndWait(publicClient, walletClient, { address: deploy.wbnbMock, abi: ERC20_ABI, functionName: "approve", args: [deploy.cWBNB, wbnbAmt] });
  }
  await sendAndWait(publicClient, walletClient, { address: deploy.cWBNB, abi: WRAPPER_ABI, functionName: "wrap", args: [addr, wbnbAmt] });

  await sendAndWait(publicClient, walletClient, { address: deploy.cUSDC, abi: WRAPPER_ABI, functionName: "setOperator", args: [deploy.vault, operatorUntil] });
  await sendAndWait(publicClient, walletClient, { address: deploy.cWBNB, abi: WRAPPER_ABI, functionName: "setOperator", args: [deploy.vault, operatorUntil] });
}

async function submitEncryptedIntent(publicClient, walletClient, sdk, vaultAddr, epochId, buyUsdc, sellWbnb) {
  const { encryptedValues, inputProof } = await sdk.encrypt({
    values: [
      { value: BigInt(buyUsdc), type: "euint64" },
      { value: BigInt(sellWbnb), type: "euint64" },
    ],
    contractAddress: vaultAddr,
    userAddress: walletClient.account.address,
  });

  return sendAndWait(publicClient, walletClient, {
    address: vaultAddr,
    abi: VAULT_ABI,
    functionName: "submitIntent",
    args: [BigInt(epochId), encryptedValues[0], encryptedValues[1], inputProof],
  });
}

async function main() {
  const deploy = JSON.parse(fs.readFileSync(DEPLOY_PATH, "utf8"));
  assert(Number(deploy.chainId) === 97, `Expected chainId 97 in manifest, got ${deploy.chainId}`);

  const pk = process.env.DEPLOYER_PK || (BURNER_PATH ? JSON.parse(fs.readFileSync(BURNER_PATH, "utf8")).privateKey : "");
  if (!pk) throw new Error("Set DEPLOYER_PK or BURNER_PATH env var to run live BSC Testnet E2E.");
  const burnerAccount = privateKeyToAccount(pk);

  const publicClient = makePublicClient();
  const rpcChainId = await publicClient.getChainId();
  assert(rpcChainId === 97, `RPC chainId mismatch: ${rpcChainId}`);

  const deployerWc = makeWalletClient(burnerAccount);
  const startBal = await publicClient.getBalance({ address: burnerAccount.address });
  const nowBlk = await publicClient.getBlock();
  const operatorUntil = Number(nowBlk.timestamp) + THIRTY_DAYS_SEC;

  console.log(`\n=== Antiphase v2.0 Live BSC Testnet (Chain 97) E2E Proof ===`);
  console.log(`Vault: ${deploy.vault}`);
  console.log(`Burner: ${burnerAccount.address} (${formatEther(startBal)} tBNB)`);

  const aliceAcc = privateKeyToAccount(generatePrivateKey());
  const bobAcc = privateKeyToAccount(generatePrivateKey());
  const charlieAcc = privateKeyToAccount(generatePrivateKey());
  const auditorAcc = privateKeyToAccount(generatePrivateKey());

  const aliceWc = makeWalletClient(aliceAcc);
  const bobWc = makeWalletClient(bobAcc);
  const charlieWc = makeWalletClient(charlieAcc);
  const auditorWc = makeWalletClient(auditorAcc);

  try {
    console.log(`\n[1/7] Funding ephemeral wallets...`);
    for (const [label, acc, amt] of [
      ["Alice", aliceAcc, parseEther("0.022")],
      ["Bob", bobAcc, parseEther("0.022")],
      ["Charlie", charlieAcc, parseEther("0.018")],
      ["Auditor", auditorAcc, parseEther("0.002")],
    ]) {
      await sendNativeAndWait(publicClient, deployerWc, acc.address, amt);
      console.log(`  Funded ${label} (${acc.address}): ${formatEther(amt)} tBNB`);
    }

    // Provision Charlie with 1 micro-USDC (0.000001) so Epoch 3 also proves live dust-Sybil rejection!
    console.log(`\n[2/7] Provisioning cUSDC + cWBNB handles & 30-day operators...`);
    await provisionWallet(publicClient, aliceWc, deploy, 5_000_000_000n, 0n, operatorUntil);
    await provisionWallet(publicClient, bobWc, deploy, 0n, parseEther("10"), operatorUntil);
    await provisionWallet(publicClient, charlieWc, deploy, 1n, 0n, operatorUntil);
    console.log(`  All 3 traders provisioned.`);

    const deployerSdk = makeZamaSdk(publicClient, deployerWc);
    const aliceSdk = makeZamaSdk(publicClient, aliceWc);
    const bobSdk = makeZamaSdk(publicClient, bobWc);
    const charlieSdk = makeZamaSdk(publicClient, charlieWc);
    const auditorSdk = makeZamaSdk(publicClient, auditorWc);

    const [priceE6, priceUpdatedAt, isChainlinkLive] = await publicClient.readContract({
      address: deploy.oracle,
      abi: ORACLE_ABI,
      functionName: "getPriceE6",
    });
    assert(isChainlinkLive === true && BigInt(priceE6) > 0n, "Chainlink oracle must be live");
    console.log(`\n[3/7] Live Chainlink BNB/USD: $${(Number(priceE6) / 1e6).toFixed(6)} (isChainlinkLive=${isChainlinkLive})`);

    // =========================================================================
    // EPOCH A: 100% Antiphase CoW Cancellation (Alice BUY == Bob SELL + Charlie DECOY)
    // =========================================================================
    const ep1Id = await ensureFreshOpenEpoch(publicClient, deployerWc, deploy.vault, 50);
    console.log(`\n[4/7] Epoch #${ep1Id}: 100% Antiphase CoW Match + Zero-Leakage On-Chain Proof`);
    const buy1Usdc = BigInt(priceE6);
    const sell1Wbnb = 1_000_000n;

    const resBeforeEp1 = await publicClient.readContract({
      address: deploy.reserve,
      abi: RESERVE_ABI,
      functionName: "settledResidualEpochs",
    });

    const recBuy1 = await submitEncryptedIntent(publicClient, aliceWc, aliceSdk, deploy.vault, ep1Id, buy1Usdc, 0n);
    const recSell1 = await submitEncryptedIntent(publicClient, bobWc, bobSdk, deploy.vault, ep1Id, 0n, sell1Wbnb);
    const recDecoy1 = await submitEncryptedIntent(publicClient, charlieWc, charlieSdk, deploy.vault, ep1Id, 0n, 0n);

    console.log(`  submitIntent gasUsed -> BUY: ${recBuy1.gasUsed}, SELL: ${recSell1.gasUsed}, DECOY: ${recDecoy1.gasUsed}`);
    console.log(`  submitIntent logs    -> BUY: ${recBuy1.logs.length}, SELL: ${recSell1.logs.length}, DECOY: ${recDecoy1.logs.length}`);
    assert(recBuy1.logs.length === recSell1.logs.length && recBuy1.logs.length === recDecoy1.logs.length, "submitIntent log parity failed");

    await waitForEpochCloseTime(publicClient, deploy.vault, ep1Id);
    const recClose1 = await sendAndWait(publicClient, deployerWc, {
      address: deploy.vault,
      abi: VAULT_ABI,
      functionName: "closeEpoch",
      args: [BigInt(ep1Id)],
    });

    const ep1SumAfterClose = await publicClient.readContract({
      address: deploy.vault,
      abi: VAULT_ABI,
      functionName: "getEpochSummary",
      args: [BigInt(ep1Id)],
    });
    const ep1ClearPrice = BigInt(ep1SumAfterClose[4]);

    const handles1 = await publicClient.readContract({
      address: deploy.vault,
      abi: VAULT_ABI,
      functionName: "getEpochDecryptHandles",
      args: [BigInt(ep1Id)],
    });
    const { res: kms1, latencyMs: kms1Ms } = await decryptPublicWithRetry(deployerSdk, [...handles1]);
    const q1 = Boolean(kms1.clearValues[handles1[0]]);
    const nw1 = BigInt(kms1.clearValues[handles1[1]]);
    const nu1 = BigInt(kms1.clearValues[handles1[2]]);
    console.log(`  Live Zama KMS (${kms1Ms}ms) -> quorum=${q1}, netWbnb=${nw1}, netUsdc=${nu1}`);
    assert(q1 === true, "Epoch 1 quorum must be true");
    if (ep1ClearPrice === BigInt(priceE6)) {
      assert(nw1 === 0n && nu1 === 0n, `Expected 0 residual on exact price match, got (${nw1}, ${nu1})`);
    }

    const recFin1 = await sendAndWait(publicClient, deployerWc, {
      address: deploy.vault,
      abi: VAULT_ABI,
      functionName: "finalizeEpoch",
      args: [BigInt(ep1Id), kms1.abiEncodedClearValues, kms1.decryptionProof],
    });

    const resAfterEp1 = await publicClient.readContract({
      address: deploy.reserve,
      abi: RESERVE_ABI,
      functionName: "settledResidualEpochs",
    });
    if (nw1 === 0n && nu1 === 0n) {
      assert(resAfterEp1 - resBeforeEp1 === 0n, "Reserve must not be touched on 100% CoW match");
    }

    const recClaimA1 = await sendAndWait(publicClient, aliceWc, { address: deploy.vault, abi: VAULT_ABI, functionName: "claim", args: [BigInt(ep1Id)] });
    const recClaimB1 = await sendAndWait(publicClient, bobWc, { address: deploy.vault, abi: VAULT_ABI, functionName: "claim", args: [BigInt(ep1Id)] });
    const recClaimC1 = await sendAndWait(publicClient, charlieWc, { address: deploy.vault, abi: VAULT_ABI, functionName: "claim", args: [BigInt(ep1Id)] });
    console.log(`  claim gasUsed -> BUY: ${recClaimA1.gasUsed}, SELL: ${recClaimB1.gasUsed}, DECOY: ${recClaimC1.gasUsed}`);
    console.log(`  claim logs    -> BUY: ${recClaimA1.logs.length}, SELL: ${recClaimB1.logs.length}, DECOY: ${recClaimC1.logs.length}`);
    assert(recClaimA1.gasUsed === recClaimB1.gasUsed && recClaimA1.gasUsed === recClaimC1.gasUsed, "claim gas parity failed");
    assert(recClaimA1.logs.length === recClaimB1.logs.length && recClaimA1.logs.length === recClaimC1.logs.length, "claim log parity failed");

    // Live EIP-712 user decrypt (positive control) + classified ACL refusal + scoped audit grant (closes M5!)
    console.log(`\n[5/7] Live EIP-712 User Decrypt + Classified ACL Refusal + Scoped Audit Grant...`);
    const alicePos1 = await publicClient.readContract({
      address: deploy.vault,
      abi: VAULT_ABI,
      functionName: "getPositionHandles",
      args: [BigInt(ep1Id), aliceAcc.address],
    });
    const aliceReceipt = await decryptUserWithRetry(aliceSdk, [
      { encryptedValue: alicePos1[2], contractAddress: deploy.vault },
      { encryptedValue: alicePos1[5], contractAddress: deploy.vault },
    ]);
    const expAliceWbnb1 = (buy1Usdc * 1_000_000n) / ep1ClearPrice;
    assert(BigInt(aliceReceipt[alicePos1[2]]) === buy1Usdc, "Alice decrypted buyUsdc mismatch");
    assert(BigInt(aliceReceipt[alicePos1[5]]) === expAliceWbnb1, "Alice decrypted claimedWbnb mismatch");

    let unauthorizedRefused = false;
    let unauthorizedError = "";
    try {
      await auditorSdk.decryption.decryptValues([{ encryptedValue: alicePos1[5], contractAddress: deploy.vault }]);
    } catch (err) {
      unauthorizedError = err?.message || String(err);
      // Classify strictly as ACL/entitlement denial (not generic network outage)
      unauthorizedRefused = /not entitled|not authorized|unauthorized|not allowed|acl|permission/i.test(unauthorizedError);
      console.log(`  PASS: Unauthorized Auditor rejected by live Zama ACL (${unauthorizedError.slice(0, 100)})`);
    }
    assert(unauthorizedRefused, `Expected classified ACL denial, got: ${unauthorizedError}`);

    const recGrantAudit = await sendAndWait(publicClient, aliceWc, {
      address: deploy.vault,
      abi: VAULT_ABI,
      functionName: "grantAuditAccess",
      args: [BigInt(ep1Id), auditorAcc.address],
    });
    const auditorDecrypted = await decryptUserWithRetry(auditorSdk, [
      { encryptedValue: alicePos1[2], contractAddress: deploy.vault },
      { encryptedValue: alicePos1[5], contractAddress: deploy.vault },
    ]);
    assert(BigInt(auditorDecrypted[alicePos1[2]]) === buy1Usdc, "Auditor decrypted input mismatch");
    assert(BigInt(auditorDecrypted[alicePos1[5]]) === expAliceWbnb1, "Auditor decrypted receipt mismatch");

    // =========================================================================
    // EPOCH B: Partial CoW + Residual Reserve Fill
    // =========================================================================
    const ep2Id = await ensureFreshOpenEpoch(publicClient, deployerWc, deploy.vault, 50);
    const [price2E6] = await publicClient.readContract({ address: deploy.oracle, abi: ORACLE_ABI, functionName: "getPriceE6" });
    console.log(`\n[6/7] Epoch #${ep2Id}: Partial CoW + Residual Reserve Settlement`);
    const buy2Usdc = BigInt(price2E6) * 2n;
    const sell2Wbnb = 500_000n;

    const recBuy2 = await submitEncryptedIntent(publicClient, aliceWc, aliceSdk, deploy.vault, ep2Id, buy2Usdc, 0n);
    const recSell2 = await submitEncryptedIntent(publicClient, bobWc, bobSdk, deploy.vault, ep2Id, 0n, sell2Wbnb);
    await waitForEpochCloseTime(publicClient, deploy.vault, ep2Id);

    const recClose2 = await sendAndWait(publicClient, deployerWc, {
      address: deploy.vault,
      abi: VAULT_ABI,
      functionName: "closeEpoch",
      args: [BigInt(ep2Id)],
    });
    const handles2 = await publicClient.readContract({
      address: deploy.vault,
      abi: VAULT_ABI,
      functionName: "getEpochDecryptHandles",
      args: [BigInt(ep2Id)],
    });
    const { res: kms2, latencyMs: kms2Ms } = await decryptPublicWithRetry(deployerSdk, [...handles2]);
    const q2 = Boolean(kms2.clearValues[handles2[0]]);
    const nw2 = BigInt(kms2.clearValues[handles2[1]]);
    const nu2 = BigInt(kms2.clearValues[handles2[2]]);
    console.log(`  Live Zama KMS (${kms2Ms}ms) -> quorum=${q2}, netWbnb=${nw2}, netUsdc=${nu2}`);
    assert(q2 === true && nw2 > 0n && nu2 === 0n, "Epoch 2 must finalize with netWbnb residual");

    const recFin2 = await sendAndWait(publicClient, deployerWc, {
      address: deploy.vault,
      abi: VAULT_ABI,
      functionName: "finalizeEpoch",
      args: [BigInt(ep2Id), kms2.abiEncodedClearValues, kms2.decryptionProof],
    });
    const recClaimA2 = await sendAndWait(publicClient, aliceWc, { address: deploy.vault, abi: VAULT_ABI, functionName: "claim", args: [BigInt(ep2Id)] });
    const recClaimB2 = await sendAndWait(publicClient, bobWc, { address: deploy.vault, abi: VAULT_ABI, functionName: "claim", args: [BigInt(ep2Id)] });

    // =========================================================================
    // EPOCH C: Live Dust Sybil (1 micro-USDC) Defense -> Masked Abort + Verified 100% Refund
    // =========================================================================
    const ep3Id = await ensureFreshOpenEpoch(publicClient, deployerWc, deploy.vault, 50);
    console.log(`\n[7/7] Epoch #${ep3Id}: Live Dust Sybil (1 micro-USDC) Defense -> Masked (false, 0, 0) + Verified Refund`);
    const buy3Usdc = BigInt(price2E6);
    const recBuy3 = await submitEncryptedIntent(publicClient, aliceWc, aliceSdk, deploy.vault, ep3Id, buy3Usdc, 0n);
    // Charlie submits 1 micro-USDC (0.000001) — previously bypassed v1 quorum, now blocked by v2 $10 threshold!
    const recDust3 = await submitEncryptedIntent(publicClient, charlieWc, charlieSdk, deploy.vault, ep3Id, 1n, 0n);
    await waitForEpochCloseTime(publicClient, deploy.vault, ep3Id);

    const recClose3 = await sendAndWait(publicClient, deployerWc, {
      address: deploy.vault,
      abi: VAULT_ABI,
      functionName: "closeEpoch",
      args: [BigInt(ep3Id)],
    });
    const handles3 = await publicClient.readContract({
      address: deploy.vault,
      abi: VAULT_ABI,
      functionName: "getEpochDecryptHandles",
      args: [BigInt(ep3Id)],
    });
    const { res: kms3, latencyMs: kms3Ms } = await decryptPublicWithRetry(deployerSdk, [...handles3]);
    const q3 = Boolean(kms3.clearValues[handles3[0]]);
    const nw3 = BigInt(kms3.clearValues[handles3[1]]);
    const nu3 = BigInt(kms3.clearValues[handles3[2]]);
    console.log(`  Live Zama KMS (${kms3Ms}ms) -> quorum=${q3}, netWbnb=${nw3}, netUsdc=${nu3}`);
    assert(q3 === false && nw3 === 0n && nu3 === 0n, "Epoch 3 dust Sybil MUST abort with masked (false, 0, 0)");

    const recFin3 = await sendAndWait(publicClient, deployerWc, {
      address: deploy.vault,
      abi: VAULT_ABI,
      functionName: "finalizeEpoch",
      args: [BigInt(ep3Id), kms3.abiEncodedClearValues, kms3.decryptionProof],
    });
    const recRefundA3 = await sendAndWait(publicClient, aliceWc, { address: deploy.vault, abi: VAULT_ABI, functionName: "claim", args: [BigInt(ep3Id)] });

    // Decrypt Alice's actual Epoch 3 refund handle via live Zama KMS to certify exact 100% refund (closes M5/Info)
    const alicePos3 = await publicClient.readContract({
      address: deploy.vault,
      abi: VAULT_ABI,
      functionName: "getPositionHandles",
      args: [BigInt(ep3Id), aliceAcc.address],
    });
    const aliceRefundDec = await decryptUserWithRetry(aliceSdk, [
      { encryptedValue: alicePos3[4], contractAddress: deploy.vault }, // claimedUsdc (full refund)
    ]);
    const refundedUsdc = BigInt(aliceRefundDec[alicePos3[4]]);
    assert(refundedUsdc === buy3Usdc, `Expected 100% refund ${buy3Usdc}, got ${refundedUsdc}`);
    console.log(`  PASS: Alice Epoch #${ep3Id} 100% encrypted refund verified live (${refundedUsdc} cUSDC)!`);

    const proofReport = {
      version: "2.0",
      network: "BSC Testnet (Chain ID 97)",
      executedAt: new Date().toISOString(),
      contracts: deploy,
      oracleSnapshot: {
        priceE6: Number(priceE6),
        priceUsd: Number(priceE6) / 1e6,
        updatedAt: Number(priceUpdatedAt),
        isChainlinkLive,
      },
      participants: {
        alice: aliceAcc.address,
        bob: bobAcc.address,
        charlieDecoyAndDust: charlieAcc.address,
        auditor: auditorAcc.address,
      },
      epoch1_fullAntiphaseCow: {
        epochId: ep1Id,
        clearingPriceE6: Number(ep1ClearPrice),
        txs: {
          submitBuy: recBuy1.transactionHash,
          submitSell: recSell1.transactionHash,
          submitDecoy: recDecoy1.transactionHash,
          closeEpoch: recClose1.transactionHash,
          finalizeEpoch: recFin1.transactionHash,
          claimBuy: recClaimA1.transactionHash,
          claimSell: recClaimB1.transactionHash,
          claimDecoy: recClaimC1.transactionHash,
          grantAuditAccess: recGrantAudit.transactionHash,
        },
        submitIntentTelemetry: {
          gasBuy: Number(recBuy1.gasUsed),
          gasSell: Number(recSell1.gasUsed),
          gasDecoy: Number(recDecoy1.gasUsed),
          logsBuy: recBuy1.logs.length,
          logsSell: recSell1.logs.length,
          logsDecoy: recDecoy1.logs.length,
        },
        claimTelemetry: {
          gasBuy: Number(recClaimA1.gasUsed),
          gasSell: Number(recClaimB1.gasUsed),
          gasDecoy: Number(recClaimC1.gasUsed),
          logsBuy: recClaimA1.logs.length,
          logsSell: recClaimB1.logs.length,
          logsDecoy: recClaimC1.logs.length,
        },
        kmsDecryption: {
          latencyMs: kms1Ms,
          quorumMet: q1,
          netWbnbFromReserve: nw1.toString(),
          netUsdcFromReserve: nu1.toString(),
          reserveEpochsDelta: Number(resAfterEp1 - resBeforeEp1),
        },
        userAndAuditVerification: {
          aliceDecryptedInputUsdc: String(aliceReceipt[alicePos1[2]]),
          aliceDecryptedReceivedWbnb: String(aliceReceipt[alicePos1[5]]),
          unauthorizedAuditorRefused: unauthorizedRefused,
          unauthorizedErrorSnippet: unauthorizedError.slice(0, 120),
          auditorDecryptedInputUsdc: String(auditorDecrypted[alicePos1[2]]),
          auditorDecryptedReceivedWbnb: String(auditorDecrypted[alicePos1[5]]),
        },
      },
      epoch2_partialCowResidualReserve: {
        epochId: ep2Id,
        txs: {
          submitBuy: recBuy2.transactionHash,
          submitSell: recSell2.transactionHash,
          closeEpoch: recClose2.transactionHash,
          finalizeEpoch: recFin2.transactionHash,
          claimBuy: recClaimA2.transactionHash,
          claimSell: recClaimB2.transactionHash,
        },
        kmsDecryption: {
          latencyMs: kms2Ms,
          quorumMet: q2,
          netWbnbFromReserve: nw2.toString(),
          netUsdcFromReserve: nu2.toString(),
        },
      },
      epoch3_sybilDecoyDefenseAbort: {
        epochId: ep3Id,
        dustSybilAmountUsdcE6: "1",
        txs: {
          submitBuy: recBuy3.transactionHash,
          submitDustSybil: recDust3.transactionHash,
          closeEpoch: recClose3.transactionHash,
          finalizeEpoch: recFin3.transactionHash,
          claimRefund: recRefundA3.transactionHash,
        },
        kmsDecryption: {
          latencyMs: kms3Ms,
          quorumMet: q3,
          netWbnbFromReserve: nw3.toString(),
          netUsdcFromReserve: nu3.toString(),
        },
        refundVerification: {
          expectedRefundUsdc: buy3Usdc.toString(),
          decryptedRefundUsdc: refundedUsdc.toString(),
          refundExactMatch: refundedUsdc === buy3Usdc,
        },
      },
    };

    const payload = JSON.stringify(proofReport, null, 2);
    fs.writeFileSync(PROOF_OUT_PATH, payload);
    fs.writeFileSync(WEB_PROOF_OUT_PATH, payload);
    console.log(`\n=== ALL 3 LIVE BSC TESTNET v2.0 EPOCHS CERTIFIED & SAVED! ===`);
  } finally {
    console.log(`Sweeping unused ephemeral tBNB back to deployer...`);
    await sweepBack(publicClient, aliceWc, burnerAccount.address);
    await sweepBack(publicClient, bobWc, burnerAccount.address);
    await sweepBack(publicClient, charlieWc, burnerAccount.address);
    await sweepBack(publicClient, auditorWc, burnerAccount.address);
    const endBal = await publicClient.getBalance({ address: burnerAccount.address });
    console.log(`Burner remaining balance: ${formatEther(endBal)} tBNB`);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error("E2E FAILED:", err);
  process.exit(1);
});
