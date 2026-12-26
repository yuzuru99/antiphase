#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, http, parseAbi, parseEther } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { bscTestnet as viemBscTestnet } from "viem/chains";
import { ZamaSDK, memoryStorage } from "@zama-fhe/sdk";
import { createConfig } from "@zama-fhe/sdk/viem";
import { bscTestnet as zamaBscTestnet } from "@zama-fhe/sdk/chains";
import { node as zamaNodeRelayer } from "@zama-fhe/sdk/node";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const RPC_URL = process.env.BSC_TESTNET_RPC || "https://data-seed-prebsc-1-s1.bnbchain.org:8545";
const TOTAL_SLICES = Math.max(2, Math.min(64, Number(process.env.TOTAL_SLICES || 16)));
const DRIP_MODE = (process.env.DRIP_MODE || "one").toLowerCase(); // "none" | "one" | "both"
const TX_GAS_PRICE = 3_000_000_000n;
const MAX_UINT48 = 281474976710655;
const MAX_UINT256 = (1n << 256n) - 1n;

const ERC20_ABI = parseAbi([
  "function mint(address to, uint256 amount) external",
  "function approve(address spender, uint256 amount) external returns (bool)",
]);
const WRAPPER_ABI = parseAbi([
  "function wrap(address to, uint256 amount) external returns (bytes32)",
  "function setOperator(address operator, uint48 until) external",
]);
const ORACLE_ABI = parseAbi([
  "function getPriceE6() external view returns (uint64 priceE6, uint256 updatedAt, bool isChainlinkLive)",
]);
const VAULT_ABI = parseAbi([
  "function currentEpochId() external view returns (uint256)",
  "function nextScheduleId() external view returns (uint256)",
  "function createSchedule(bytes32 encSliceBuyUsdc, bytes32 encSliceSellWbnb, bytes inputProof, uint16 totalSlices, uint256 startEpochId) external returns (uint256)",
  "function executeScheduleSlice(uint256 scheduleId) external",
]);

async function sendAndWait(pub, wc, params) {
  const hash = await wc.writeContract({ gasPrice: TX_GAS_PRICE, ...params });
  const rec = await pub.waitForTransactionReceipt({ hash, confirmations: 1 });
  if (rec.status !== "success") throw new Error(`Reverted: ${hash}`);
  return rec;
}

async function main() {
  const deploy = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "bsc-testnet.json"), "utf8"));
  const pk = process.env.DEPLOYER_PK || (process.env.BURNER_PATH ? JSON.parse(fs.readFileSync(process.env.BURNER_PATH, "utf8")).privateKey : "");
  if (!pk) throw new Error("Set DEPLOYER_PK or BURNER_PATH");

  const pub = createPublicClient({ chain: viemBscTestnet, transport: http(RPC_URL, { retryCount: 4 }) });
  const deployerAcc = privateKeyToAccount(pk);
  const deployerWc = createWalletClient({ account: deployerAcc, chain: viemBscTestnet, transport: http(RPC_URL, { retryCount: 4 }) });

  const [priceE6] = await pub.readContract({ address: deploy.oracle, abi: ORACLE_ABI, functionName: "getPriceE6" });
  const currEp = await pub.readContract({ address: deploy.vault, abi: VAULT_ABI, functionName: "currentEpochId" });

  // Create 2 distinct institutional treasury demo wallets (DAO Buyer + Market Maker Seller)
  const buyDao = privateKeyToAccount(generatePrivateKey());
  const sellDesk = privateKeyToAccount(generatePrivateKey());
  const buyWc = createWalletClient({ account: buyDao, chain: viemBscTestnet, transport: http(RPC_URL, { retryCount: 4 }) });
  const sellWc = createWalletClient({ account: sellDesk, chain: viemBscTestnet, transport: http(RPC_URL, { retryCount: 4 }) });

  for (const acc of [buyDao, sellDesk]) {
    const h = await deployerWc.sendTransaction({ to: acc.address, value: parseEther("0.02"), gasPrice: TX_GAS_PRICE });
    await pub.waitForTransactionReceipt({ hash: h });
  }

  // Size each slice at ~0.5 BNB equivalent and mint/wrap enough for all TOTAL_SLICES upfront
  const buySlice = BigInt(priceE6) / 2n;
  const buyTotalMint = buySlice * BigInt(TOTAL_SLICES) + 1_000_000_000n;
  const sellSlice = 500_000n; // 0.5 cWBNB (6 decimals)
  const sellTotalWbnb = parseEther(String(Math.ceil(0.5 * TOTAL_SLICES) + 2));

  // Provision Buy DAO (cUSDC + enc(0) cWBNB)
  await sendAndWait(pub, buyWc, { address: deploy.usdcMock, abi: ERC20_ABI, functionName: "mint", args: [buyDao.address, buyTotalMint] });
  await sendAndWait(pub, buyWc, { address: deploy.usdcMock, abi: ERC20_ABI, functionName: "approve", args: [deploy.cUSDC, MAX_UINT256] });
  await sendAndWait(pub, buyWc, { address: deploy.cUSDC, abi: WRAPPER_ABI, functionName: "wrap", args: [buyDao.address, buyTotalMint] });
  await sendAndWait(pub, buyWc, { address: deploy.cWBNB, abi: WRAPPER_ABI, functionName: "wrap", args: [buyDao.address, 0n] });
  await sendAndWait(pub, buyWc, { address: deploy.cUSDC, abi: WRAPPER_ABI, functionName: "setOperator", args: [deploy.vault, MAX_UINT48] });
  await sendAndWait(pub, buyWc, { address: deploy.cWBNB, abi: WRAPPER_ABI, functionName: "setOperator", args: [deploy.vault, MAX_UINT48] });

  // Provision Sell Desk (enc(0) cUSDC + cWBNB)
  await sendAndWait(pub, sellWc, { address: deploy.wbnbMock, abi: ERC20_ABI, functionName: "mint", args: [sellDesk.address, sellTotalWbnb] });
  await sendAndWait(pub, sellWc, { address: deploy.wbnbMock, abi: ERC20_ABI, functionName: "approve", args: [deploy.cWBNB, MAX_UINT256] });
  await sendAndWait(pub, sellWc, { address: deploy.cWBNB, abi: WRAPPER_ABI, functionName: "wrap", args: [sellDesk.address, sellTotalWbnb] });
  await sendAndWait(pub, sellWc, { address: deploy.cUSDC, abi: WRAPPER_ABI, functionName: "wrap", args: [sellDesk.address, 0n] });
  await sendAndWait(pub, sellWc, { address: deploy.cUSDC, abi: WRAPPER_ABI, functionName: "setOperator", args: [deploy.vault, MAX_UINT48] });
  await sendAndWait(pub, sellWc, { address: deploy.cWBNB, abi: WRAPPER_ABI, functionName: "setOperator", args: [deploy.vault, MAX_UINT48] });

  const makeSdk = (wc) =>
    new ZamaSDK(
      createConfig({
        chains: [zamaBscTestnet],
        publicClient: pub,
        walletClient: wc,
        relayers: { [zamaBscTestnet.id]: zamaNodeRelayer({ timeout: 180_000 }) },
        storage: memoryStorage,
      })
    );

  const buySdk = makeSdk(buyWc);
  const sellSdk = makeSdk(sellWc);

  const buySchedId = await pub.readContract({ address: deploy.vault, abi: VAULT_ABI, functionName: "nextScheduleId" });
  const encBuy = await buySdk.encrypt({
    values: [
      { value: buySlice, type: "euint64" },
      { value: 0n, type: "euint64" },
    ],
    contractAddress: deploy.vault,
    userAddress: buyDao.address,
  });
  const recSchedBuy = await sendAndWait(pub, buyWc, {
    address: deploy.vault,
    abi: VAULT_ABI,
    functionName: "createSchedule",
    args: [encBuy.encryptedValues[0], encBuy.encryptedValues[1], encBuy.inputProof, TOTAL_SLICES, currEp],
  });

  const sellSchedId = await pub.readContract({ address: deploy.vault, abi: VAULT_ABI, functionName: "nextScheduleId" });
  const encSell = await sellSdk.encrypt({
    values: [
      { value: 0n, type: "euint64" },
      { value: sellSlice, type: "euint64" },
    ],
    contractAddress: deploy.vault,
    userAddress: sellDesk.address,
  });
  const recSchedSell = await sendAndWait(pub, sellWc, {
    address: deploy.vault,
    abi: VAULT_ABI,
    functionName: "createSchedule",
    args: [encSell.encryptedValues[0], encSell.encryptedValues[1], encSell.inputProof, TOTAL_SLICES, currEp],
  });

  const dripHashes = [];
  if (DRIP_MODE === "one" || DRIP_MODE === "both") {
    const recDrip1 = await sendAndWait(pub, deployerWc, {
      address: deploy.vault,
      abi: VAULT_ABI,
      functionName: "executeScheduleSlice",
      args: [buySchedId],
    });
    dripHashes.push({ scheduleId: Number(buySchedId), tx: recDrip1.transactionHash });
  }
  if (DRIP_MODE === "both") {
    const recDrip2 = await sendAndWait(pub, deployerWc, {
      address: deploy.vault,
      abi: VAULT_ABI,
      functionName: "executeScheduleSlice",
      args: [sellSchedId],
    });
    dripHashes.push({ scheduleId: Number(sellSchedId), tx: recDrip2.transactionHash });
  }

  console.log(
    JSON.stringify(
      {
        startEpochId: Number(currEp),
        totalSlices: TOTAL_SLICES,
        dripMode: DRIP_MODE,
        buySchedule: {
          id: Number(buySchedId),
          owner: buyDao.address,
          sliceUsdcE6: buySlice.toString(),
          tx: recSchedBuy.transactionHash,
        },
        sellSchedule: {
          id: Number(sellSchedId),
          owner: sellDesk.address,
          sliceWbnbE6: sellSlice.toString(),
          tx: recSchedSell.transactionHash,
        },
        drips: dripHashes,
      },
      null,
      2
    )
  );
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
