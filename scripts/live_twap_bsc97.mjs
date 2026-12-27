#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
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
const TX_GAS_PRICE = 1_500_000_000n;
const THIRTY_DAYS_SEC = 30 * 24 * 60 * 60;

// Validate CLI env parameters BEFORE creating or funding wallets (closes Web L10)
const rawSlices = process.env.TOTAL_SLICES ?? "16";
if (!/^\d+$/.test(rawSlices)) throw new Error(`Invalid TOTAL_SLICES: ${rawSlices}`);
const TOTAL_SLICES = Number(rawSlices);
if (!Number.isSafeInteger(TOTAL_SLICES) || TOTAL_SLICES < 2 || TOTAL_SLICES > 64) {
  throw new Error(`TOTAL_SLICES must be an integer in [2, 64], got ${rawSlices}`);
}
const DRIP_MODE = (process.env.DRIP_MODE ?? "one").toLowerCase();
if (!["none", "one", "both"].includes(DRIP_MODE)) {
  throw new Error(`Invalid DRIP_MODE "${DRIP_MODE}" (expected: none | one | both)`);
}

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
  "function getEpochSummary(uint256) external view returns (uint8 status, uint48 openedAt, uint48 closesAt, uint48 closedAt, uint64 clearingPriceE6, uint32 submissionCount, uint32 epochMinQuorum, bool quorumMet, uint64 clearedNetWbnb, uint64 clearedNetUsdc, uint64 reserveUsdcPaid, uint64 reserveWbnbPaid)",
  "function createSchedule(bytes32 encSliceBuyUsdc, bytes32 encSliceSellWbnb, bytes inputProof, uint16 totalSlices, uint256 startEpochId) external returns (uint256)",
  "function executeScheduleSlice(uint256 scheduleId) external",
  "function closeEpoch(uint256 epochId) external",
  "event TwapScheduleCreated(uint256 indexed scheduleId, address indexed owner, uint16 totalSlices, uint256 startEpochId)",
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sendAndWait(pub, wc, params) {
  const hash = await wc.writeContract({ gasPrice: TX_GAS_PRICE, ...params });
  const rec = await pub.waitForTransactionReceipt({ hash, confirmations: 1 });
  if (rec.status !== "success") throw new Error(`Reverted: ${hash}`);
  return rec;
}

function decodeCreatedScheduleId(receipt, vaultAddr, expectedOwner) {
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== vaultAddr.toLowerCase()) continue;
    try {
      const dec = decodeEventLog({ abi: VAULT_ABI, data: log.data, topics: log.topics });
      if (dec.eventName === "TwapScheduleCreated") {
        if (dec.args.owner.toLowerCase() !== expectedOwner.toLowerCase()) {
          throw new Error(`Owner mismatch in TwapScheduleCreated: ${dec.args.owner}`);
        }
        return BigInt(dec.args.scheduleId);
      }
    } catch {
      // ignore non-matching logs
    }
  }
  throw new Error(`TwapScheduleCreated event not found in tx ${receipt.transactionHash}`);
}

async function sweepBack(pub, wc, toAddr) {
  try {
    const bal = await pub.getBalance({ address: wc.account.address });
    const fee = 21_000n * TX_GAS_PRICE;
    if (bal > fee + parseEther("0.0002")) {
      const h = await wc.sendTransaction({ to: toAddr, value: bal - fee, gas: 21_000n, gasPrice: TX_GAS_PRICE });
      await pub.waitForTransactionReceipt({ hash: h, confirmations: 1 });
    }
  } catch {
    // non-fatal
  }
}

async function main() {
  const deploy = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "bsc-testnet.json"), "utf8"));
  if (Number(deploy.chainId) !== 97) throw new Error(`Expected chainId 97, got ${deploy.chainId}`);

  const pk = process.env.DEPLOYER_PK || (process.env.BURNER_PATH ? JSON.parse(fs.readFileSync(process.env.BURNER_PATH, "utf8")).privateKey : "");
  if (!pk) throw new Error("Set DEPLOYER_PK or BURNER_PATH");

  const pub = createPublicClient({ chain: viemBscTestnet, transport: http(RPC_URL, { retryCount: 4 }) });
  if ((await pub.getChainId()) !== 97) throw new Error("RPC chainId != 97");

  const deployerAcc = privateKeyToAccount(pk);
  const deployerWc = createWalletClient({ account: deployerAcc, chain: viemBscTestnet, transport: http(RPC_URL, { retryCount: 4 }) });
  const nowBlk = await pub.getBlock();
  const operatorUntil = Number(nowBlk.timestamp) + THIRTY_DAYS_SEC;

  const [priceE6] = await pub.readContract({ address: deploy.oracle, abi: ORACLE_ABI, functionName: "getPriceE6" });

  const buyDao = privateKeyToAccount(generatePrivateKey());
  const sellDesk = privateKeyToAccount(generatePrivateKey());
  const buyWc = createWalletClient({ account: buyDao, chain: viemBscTestnet, transport: http(RPC_URL, { retryCount: 4 }) });
  const sellWc = createWalletClient({ account: sellDesk, chain: viemBscTestnet, transport: http(RPC_URL, { retryCount: 4 }) });

  try {
    for (const acc of [buyDao, sellDesk]) {
      const h = await deployerWc.sendTransaction({ to: acc.address, value: parseEther("0.011"), gasPrice: TX_GAS_PRICE });
      const r = await pub.waitForTransactionReceipt({ hash: h, confirmations: 1 });
      if (r.status !== "success") throw new Error(`Funding tx failed: ${h}`);
    }

    const buySlice = BigInt(priceE6) / 2n;
    const buyTotalMint = buySlice * BigInt(TOTAL_SLICES) + 1_000_000_000n;
    const sellSlice = 500_000n;
    const sellTotalWbnb = parseEther(String(Math.ceil(0.5 * TOTAL_SLICES) + 2));

    await sendAndWait(pub, buyWc, { address: deploy.usdcMock, abi: ERC20_ABI, functionName: "mint", args: [buyDao.address, buyTotalMint] });
    await sendAndWait(pub, buyWc, { address: deploy.usdcMock, abi: ERC20_ABI, functionName: "approve", args: [deploy.cUSDC, buyTotalMint] });
    await sendAndWait(pub, buyWc, { address: deploy.cUSDC, abi: WRAPPER_ABI, functionName: "wrap", args: [buyDao.address, buyTotalMint] });
    await sendAndWait(pub, buyWc, { address: deploy.cWBNB, abi: WRAPPER_ABI, functionName: "wrap", args: [buyDao.address, 0n] });
    await sendAndWait(pub, buyWc, { address: deploy.cUSDC, abi: WRAPPER_ABI, functionName: "setOperator", args: [deploy.vault, operatorUntil] });
    await sendAndWait(pub, buyWc, { address: deploy.cWBNB, abi: WRAPPER_ABI, functionName: "setOperator", args: [deploy.vault, operatorUntil] });

    await sendAndWait(pub, sellWc, { address: deploy.wbnbMock, abi: ERC20_ABI, functionName: "mint", args: [sellDesk.address, sellTotalWbnb] });
    await sendAndWait(pub, sellWc, { address: deploy.wbnbMock, abi: ERC20_ABI, functionName: "approve", args: [deploy.cWBNB, sellTotalWbnb] });
    await sendAndWait(pub, sellWc, { address: deploy.cWBNB, abi: WRAPPER_ABI, functionName: "wrap", args: [sellDesk.address, sellTotalWbnb] });
    await sendAndWait(pub, sellWc, { address: deploy.cUSDC, abi: WRAPPER_ABI, functionName: "wrap", args: [sellDesk.address, 0n] });
    await sendAndWait(pub, sellWc, { address: deploy.cUSDC, abi: WRAPPER_ABI, functionName: "setOperator", args: [deploy.vault, operatorUntil] });
    await sendAndWait(pub, sellWc, { address: deploy.cWBNB, abi: WRAPPER_ABI, functionName: "setOperator", args: [deploy.vault, operatorUntil] });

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

    // Pre-encrypt before reading the live epoch so startEpochId is fresh right at broadcast time (closes L11)
    const encBuy = await buySdk.encrypt({
      values: [
        { value: buySlice, type: "euint64" },
        { value: 0n, type: "euint64" },
      ],
      contractAddress: deploy.vault,
      userAddress: buyDao.address,
    });
    const encSell = await sellSdk.encrypt({
      values: [
        { value: 0n, type: "euint64" },
        { value: sellSlice, type: "euint64" },
      ],
      contractAddress: deploy.vault,
      userAddress: sellDesk.address,
    });

    // Ensure current epoch has enough time left before closesAt if we plan to drip immediately
    let currEp = await pub.readContract({ address: deploy.vault, abi: VAULT_ABI, functionName: "currentEpochId" });
    const epSum = await pub.readContract({ address: deploy.vault, abi: VAULT_ABI, functionName: "getEpochSummary", args: [currEp] });
    const latestBlk = await pub.getBlock();
    const remSec = Number(epSum[2]) - Number(latestBlk.timestamp);
    if (DRIP_MODE !== "none" && remSec < 35) {
      if (remSec > 0) await sleep((remSec + 3) * 1000);
      await sendAndWait(pub, deployerWc, { address: deploy.vault, abi: VAULT_ABI, functionName: "closeEpoch", args: [currEp] });
      currEp = await pub.readContract({ address: deploy.vault, abi: VAULT_ABI, functionName: "currentEpochId" });
    }

    const recSchedBuy = await sendAndWait(pub, buyWc, {
      address: deploy.vault,
      abi: VAULT_ABI,
      functionName: "createSchedule",
      args: [encBuy.encryptedValues[0], encBuy.encryptedValues[1], encBuy.inputProof, TOTAL_SLICES, currEp],
    });
    // Decode authoritative schedule ID from TwapScheduleCreated event log (closes M7)
    const buySchedId = decodeCreatedScheduleId(recSchedBuy, deploy.vault, buyDao.address);

    const freshEpForSell = await pub.readContract({ address: deploy.vault, abi: VAULT_ABI, functionName: "currentEpochId" });
    const sellStartEp = freshEpForSell > currEp ? freshEpForSell : currEp;
    const recSchedSell = await sendAndWait(pub, sellWc, {
      address: deploy.vault,
      abi: VAULT_ABI,
      functionName: "createSchedule",
      args: [encSell.encryptedValues[0], encSell.encryptedValues[1], encSell.inputProof, TOTAL_SLICES, sellStartEp],
    });
    const sellSchedId = decodeCreatedScheduleId(recSchedSell, deploy.vault, sellDesk.address);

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
            tx: recSchedBuy.transactionHash,
          },
          sellSchedule: {
            id: Number(sellSchedId),
            owner: sellDesk.address,
            tx: recSchedSell.transactionHash,
          },
          drips: dripHashes,
        },
        null,
        2
      )
    );
  } finally {
    await sweepBack(pub, buyWc, deployerAcc.address);
    await sweepBack(pub, sellWc, deployerAcc.address);
    const bal = await pub.getBalance({ address: deployerAcc.address });
    console.error(`Burner remaining balance: ${formatEther(bal)} tBNB`);
  }
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
