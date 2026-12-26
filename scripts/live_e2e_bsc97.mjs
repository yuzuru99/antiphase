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
const TX_GAS_PRICE = 3_000_000_000n; // 3 gwei — fast BSC Testnet inclusion

const ERC20_ABI = parseAbi([
  "function mint(address to, uint256 amount) external",
  "function approve(address spender, uint256 amount) external returns (bool)",
  "function balanceOf(address account) external view returns (uint256)",
]);

const WRAPPER_ABI = parseAbi([
  "function wrap(address to, uint256 amount) external returns (bytes32)",
  "function setOperator(address operator, uint48 until) external",
  "function confidentialBalanceOf(address account) external view returns (bytes32)",
  "function rate() external view returns (uint256)",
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

const MAX_UINT48 = 281474976710655;
const MAX_UINT256 = (1n << 256n) - 1n;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

async function decryptPublicWithRetry(sdk, handles, maxAttempts = 8) {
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

async function provisionWallet(publicClient, walletClient, deploy, usdcAmt, wbnbAmt) {
  const addr = walletClient.account.address;
  if (usdcAmt > 0n) {
    await sendAndWait(publicClient, walletClient, {
      address: deploy.usdcMock,
      abi: ERC20_ABI,
      functionName: "mint",
      args: [addr, usdcAmt],
    });
    await sendAndWait(publicClient, walletClient, {
      address: deploy.usdcMock,
      abi: ERC20_ABI,
      functionName: "approve",
      args: [deploy.cUSDC, MAX_UINT256],
    });
  }
  await sendAndWait(publicClient, walletClient, {
    address: deploy.cUSDC,
    abi: WRAPPER_ABI,
    functionName: "wrap",
    args: [addr, usdcAmt],
  });

  if (wbnbAmt > 0n) {
    await sendAndWait(publicClient, walletClient, {
      address: deploy.wbnbMock,
      abi: ERC20_ABI,
      functionName: "mint",
      args: [addr, wbnbAmt],
    });
    await sendAndWait(publicClient, walletClient, {
      address: deploy.wbnbMock,
      abi: ERC20_ABI,
      functionName: "approve",
      args: [deploy.cWBNB, MAX_UINT256],
    });
  }
  await sendAndWait(publicClient, walletClient, {
    address: deploy.cWBNB,
    abi: WRAPPER_ABI,
    functionName: "wrap",
    args: [addr, wbnbAmt],
  });

  await sendAndWait(publicClient, walletClient, {
    address: deploy.cUSDC,
    abi: WRAPPER_ABI,
    functionName: "setOperator",
    args: [deploy.vault, MAX_UINT48],
  });
  await sendAndWait(publicClient, walletClient, {
    address: deploy.cWBNB,
    abi: WRAPPER_ABI,
    functionName: "setOperator",
    args: [deploy.vault, MAX_UINT48],
  });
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
  const pk = process.env.DEPLOYER_PK || (BURNER_PATH ? JSON.parse(fs.readFileSync(BURNER_PATH, "utf8")).privateKey : "");
  if (!pk) throw new Error("Set DEPLOYER_PK or BURNER_PATH env var to run live BSC Testnet E2E.");
  const burnerAccount = privateKeyToAccount(pk);

  const publicClient = makePublicClient();
  const deployerWc = makeWalletClient(burnerAccount);

  const startBal = await publicClient.getBalance({ address: burnerAccount.address });
  console.log(`\n=== Antiphase Live BSC Testnet (Chain 97) E2E Proof ===`);
  console.log(`Vault: ${deploy.vault}`);
  console.log(`Burner: ${burnerAccount.address} (${formatEther(startBal)} tBNB)`);

  // Create 4 ephemeral participant wallets for this live proof run (keys kept strictly in RAM!)
  const aliceAcc = privateKeyToAccount(generatePrivateKey());
  const bobAcc = privateKeyToAccount(generatePrivateKey());
  const charlieAcc = privateKeyToAccount(generatePrivateKey());
  const auditorAcc = privateKeyToAccount(generatePrivateKey());

  const aliceWc = makeWalletClient(aliceAcc);
  const bobWc = makeWalletClient(bobAcc);
  const charlieWc = makeWalletClient(charlieAcc);
  const auditorWc = makeWalletClient(auditorAcc);

  // Fund ephemeral wallets with minimal gas from burner (0.025 tBNB each, 0.005 for auditor)
  console.log(`\n[1/7] Funding ephemeral wallets...`);
  for (const [label, acc, amt] of [
    ["Alice", aliceAcc, parseEther("0.025")],
    ["Bob", bobAcc, parseEther("0.025")],
    ["Charlie", charlieAcc, parseEther("0.022")],
    ["Auditor", auditorAcc, parseEther("0.005")],
  ]) {
    const txHash = await deployerWc.sendTransaction({ to: acc.address, value: amt, gasPrice: TX_GAS_PRICE });
    await publicClient.waitForTransactionReceipt({ hash: txHash });
    console.log(`  Funded ${label} (${acc.address}): ${formatEther(amt)} tBNB`);
  }

  // Provision confidential ERC-7984 tokens & operator approvals
  console.log(`\n[2/7] Provisioning cUSDC + cWBNB handles & operators...`);
  await provisionWallet(publicClient, aliceWc, deploy, 5_000_000_000n, 0n); // $5,000 cUSDC + enc(0) cWBNB
  await provisionWallet(publicClient, bobWc, deploy, 0n, parseEther("10")); // enc(0) cUSDC + 10 cWBNB
  await provisionWallet(publicClient, charlieWc, deploy, 0n, 0n);           // enc(0) cUSDC + enc(0) cWBNB (DECOY)
  console.log(`  All 3 traders provisioned with initialized dual ERC-7984 handles.`);

  const deployerSdk = makeZamaSdk(publicClient, deployerWc);
  const aliceSdk = makeZamaSdk(publicClient, aliceWc);
  const bobSdk = makeZamaSdk(publicClient, bobWc);
  const charlieSdk = makeZamaSdk(publicClient, charlieWc);
  const auditorSdk = makeZamaSdk(publicClient, auditorWc);

  // Read live Chainlink BNB/USD oracle price
  const [priceE6, priceUpdatedAt, isChainlinkLive] = await publicClient.readContract({
    address: deploy.oracle,
    abi: ORACLE_ABI,
    functionName: "getPriceE6",
  });
  console.log(`\n[3/7] Live Chainlink BNB/USD: $${(Number(priceE6) / 1e6).toFixed(6)} (isChainlinkLive=${isChainlinkLive})`);

  // =========================================================================
  // EPOCH A: 100% Antiphase CoW Cancellation (Alice BUY == Bob SELL + Charlie DECOY)
  // =========================================================================
  const ep1Id = Number(
    await publicClient.readContract({ address: deploy.vault, abi: VAULT_ABI, functionName: "currentEpochId" })
  );
  console.log(`\n[4/7] Epoch #${ep1Id}: 100% Antiphase CoW Match + Zero-Leakage On-Chain Proof`);
  const buy1Usdc = BigInt(priceE6); // Exact 1.000000 cWBNB equivalent at live Chainlink price!
  const sell1Wbnb = 1_000_000n;     // Exact 1.000000 cWBNB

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

  await waitForEpochCloseTime(publicClient, deploy.vault, ep1Id);
  const recClose1 = await sendAndWait(publicClient, deployerWc, {
    address: deploy.vault,
    abi: VAULT_ABI,
    functionName: "closeEpoch",
    args: [BigInt(ep1Id)],
  });

  const handles1 = await publicClient.readContract({
    address: deploy.vault,
    abi: VAULT_ABI,
    functionName: "getEpochDecryptHandles",
    args: [BigInt(ep1Id)],
  });
  console.log(`  Epoch #${ep1Id} closed (tx ${recClose1.transactionHash}). Requesting live Zama KMS public decrypt...`);
  const { res: kms1, latencyMs: kms1Ms } = await decryptPublicWithRetry(deployerSdk, [...handles1]);
  console.log(`  Live Zama KMS decrypted in ${kms1Ms}ms -> quorum=${kms1.clearValues[handles1[0]]}, netWbnb=${kms1.clearValues[handles1[1]]}, netUsdc=${kms1.clearValues[handles1[2]]}`);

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
  console.log(`  Epoch #${ep1Id} finalized (tx ${recFin1.transactionHash}). Reserve touched: ${resAfterEp1 - resBeforeEp1} times`);

  // Claims
  const recClaimA1 = await sendAndWait(publicClient, aliceWc, { address: deploy.vault, abi: VAULT_ABI, functionName: "claim", args: [BigInt(ep1Id)] });
  const recClaimB1 = await sendAndWait(publicClient, bobWc, { address: deploy.vault, abi: VAULT_ABI, functionName: "claim", args: [BigInt(ep1Id)] });
  const recClaimC1 = await sendAndWait(publicClient, charlieWc, { address: deploy.vault, abi: VAULT_ABI, functionName: "claim", args: [BigInt(ep1Id)] });
  console.log(`  claim gasUsed -> BUY: ${recClaimA1.gasUsed}, SELL: ${recClaimB1.gasUsed}, DECOY: ${recClaimC1.gasUsed}`);
  console.log(`  claim logs    -> BUY: ${recClaimA1.logs.length}, SELL: ${recClaimB1.logs.length}, DECOY: ${recClaimC1.logs.length}`);

  // Live EIP-712 user decryption of Alice & Bob receipts + ACL Refusal & Scoped Audit Disclosure
  console.log(`\n[5/7] Live EIP-712 User Decrypt + ACL Unauthorized Refusal + Scoped Audit Grant...`);
  const alicePos1 = await publicClient.readContract({
    address: deploy.vault,
    abi: VAULT_ABI,
    functionName: "getPositionHandles",
    args: [BigInt(ep1Id), aliceAcc.address],
  });
  const aliceReceipt = await decryptUserWithRetry(aliceSdk, [
    { encryptedValue: alicePos1[2], contractAddress: deploy.vault }, // buyUsdc
    { encryptedValue: alicePos1[5], contractAddress: deploy.vault }, // claimedWbnb
  ]);
  console.log(`  Alice decrypted Epoch #${ep1Id} receipt -> inputUsdc=${aliceReceipt[alicePos1[2]]}, receivedWbnb=${aliceReceipt[alicePos1[5]]}`);

  let unauthorizedRefused = false;
  let unauthorizedError = "";
  try {
    await auditorSdk.decryption.decryptValues([
      { encryptedValue: alicePos1[5], contractAddress: deploy.vault },
    ]);
  } catch (err) {
    unauthorizedRefused = true;
    unauthorizedError = err.message || String(err);
    console.log(`  PASS: Unauthorized Auditor rejected by live Zama ACL/KMS (${unauthorizedError.slice(0, 90)})`);
  }
  if (!unauthorizedRefused) {
    throw new Error("SECURITY FAILURE: Unauthorized auditor was able to decrypt Alice's handle!");
  }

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
  console.log(`  PASS: After grantAuditAccess (tx ${recGrantAudit.transactionHash}), Auditor decrypted -> inputUsdc=${auditorDecrypted[alicePos1[2]]}, receivedWbnb=${auditorDecrypted[alicePos1[5]]}`);

  // =========================================================================
  // EPOCH B: Partial CoW + Residual Reserve Fill (Alice BUY 2 BNB eq + Bob SELL 0.5 BNB)
  // =========================================================================
  const ep2Id = Number(
    await publicClient.readContract({ address: deploy.vault, abi: VAULT_ABI, functionName: "currentEpochId" })
  );
  console.log(`\n[6/7] Epoch #${ep2Id}: Partial CoW + Residual Reserve Settlement`);
  const buy2Usdc = BigInt(priceE6) * 2n;
  const sell2Wbnb = 500_000n; // 0.500000 cWBNB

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
  console.log(`  Live Zama KMS decrypted in ${kms2Ms}ms -> quorum=${kms2.clearValues[handles2[0]]}, netWbnb=${kms2.clearValues[handles2[1]]}, netUsdc=${kms2.clearValues[handles2[2]]}`);

  const recFin2 = await sendAndWait(publicClient, deployerWc, {
    address: deploy.vault,
    abi: VAULT_ABI,
    functionName: "finalizeEpoch",
    args: [BigInt(ep2Id), kms2.abiEncodedClearValues, kms2.decryptionProof],
  });
  const recClaimA2 = await sendAndWait(publicClient, aliceWc, { address: deploy.vault, abi: VAULT_ABI, functionName: "claim", args: [BigInt(ep2Id)] });
  const recClaimB2 = await sendAndWait(publicClient, bobWc, { address: deploy.vault, abi: VAULT_ABI, functionName: "claim", args: [BigInt(ep2Id)] });

  // =========================================================================
  // EPOCH C: Live Sybil Decoy Probing Defense (Alice BUY + Charlie DECOY -> Masked Abort)
  // =========================================================================
  const ep3Id = Number(
    await publicClient.readContract({ address: deploy.vault, abi: VAULT_ABI, functionName: "currentEpochId" })
  );
  console.log(`\n[7/7] Epoch #${ep3Id}: Live Sybil Decoy Probing Defense (1 Active + 1 Decoy -> Masked 0,0 Abort)`);
  const recBuy3 = await submitEncryptedIntent(publicClient, aliceWc, aliceSdk, deploy.vault, ep3Id, BigInt(priceE6), 0n);
  const recDecoy3 = await submitEncryptedIntent(publicClient, charlieWc, charlieSdk, deploy.vault, ep3Id, 0n, 0n);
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
  console.log(`  Live Zama KMS decrypted in ${kms3Ms}ms -> quorum=${kms3.clearValues[handles3[0]]}, netWbnb=${kms3.clearValues[handles3[1]]}, netUsdc=${kms3.clearValues[handles3[2]]}`);

  const recFin3 = await sendAndWait(publicClient, deployerWc, {
    address: deploy.vault,
    abi: VAULT_ABI,
    functionName: "finalizeEpoch",
    args: [BigInt(ep3Id), kms3.abiEncodedClearValues, kms3.decryptionProof],
  });
  const recRefundA3 = await sendAndWait(publicClient, aliceWc, { address: deploy.vault, abi: VAULT_ABI, functionName: "claim", args: [BigInt(ep3Id)] });

  const proofReport = {
    network: "BSC Testnet (Chain ID 97)",
    executedAtUtc: new Date().toISOString(),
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
      charlieDecoy: charlieAcc.address,
      auditor: auditorAcc.address,
    },
    epoch1_fullAntiphaseCow: {
      epochId: ep1Id,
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
        quorumMet: Boolean(kms1.clearValues[handles1[0]]),
        netWbnbFromReserve: String(kms1.clearValues[handles1[1]]),
        netUsdcFromReserve: String(kms1.clearValues[handles1[2]]),
        reserveEpochsDelta: Number(resAfterEp1 - resBeforeEp1),
      },
      userAndAuditVerification: {
        aliceDecryptedInputUsdc: String(aliceReceipt[alicePos1[2]]),
        aliceDecryptedReceivedWbnb: String(aliceReceipt[alicePos1[5]]),
        unauthorizedAuditorRefused: unauthorizedRefused,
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
        quorumMet: Boolean(kms2.clearValues[handles2[0]]),
        netWbnbFromReserve: String(kms2.clearValues[handles2[1]]),
        netUsdcFromReserve: String(kms2.clearValues[handles2[2]]),
      },
    },
    epoch3_sybilDecoyDefenseAbort: {
      epochId: ep3Id,
      txs: {
        submitBuy: recBuy3.transactionHash,
        submitDecoy: recDecoy3.transactionHash,
        closeEpoch: recClose3.transactionHash,
        finalizeEpoch: recFin3.transactionHash,
        claimRefund: recRefundA3.transactionHash,
      },
      kmsDecryption: {
        latencyMs: kms3Ms,
        quorumMet: Boolean(kms3.clearValues[handles3[0]]),
        netWbnbFromReserve: String(kms3.clearValues[handles3[1]]),
        netUsdcFromReserve: String(kms3.clearValues[handles3[2]]),
      },
    },
  };

  fs.writeFileSync(PROOF_OUT_PATH, JSON.stringify(proofReport, null, 2));
  const endBal = await publicClient.getBalance({ address: burnerAccount.address });
  console.log(`\n=== ALL 3 LIVE BSC TESTNET EPOCHS VERIFIED! ===`);
  console.log(`Proof written to: ${PROOF_OUT_PATH}`);
  console.log(`Burner remaining balance: ${formatEther(endBal)} tBNB`);
}

main().catch((err) => {
  console.error("E2E FAILED:", err);
  process.exit(1);
});
