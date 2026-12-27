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

// Independently pinned v2.1 BSC Testnet release anchor (closes H-01)
const PINNED_RELEASE = {
  chainId: 97,
  vault: "0x966724A9b77f0c327C6092168E3ee123FBC79F9C",
  reserve: "0x2d63617D71A39986D6cb109ef9ff7152fF184ab9",
  oracle: "0x5BCE5ecf370e581D328A5189EdE0Cde8C8c06016",
  cUSDC: "0xbD875FBC6048461f703691793049Da082CeF9e78",
  usdcMock: "0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC",
  cWBNB: "0x27fe4C082877FCA62bF07082fe6d3f78946a9ca0",
  wbnbMock: "0xB1ff1fE50D3749a5Daa77C96D11589F0CA028cC4",
  chainlinkBnbUsd: "0x2514895c72f50D8bd4B4F9b1110F0D6bD2c97526",
};

const RPC_URL = process.env.BSC_TESTNET_RPC || "https://bsc-testnet-rpc.publicnode.com";
const TX_GAS_PRICE = BigInt(process.env.TX_GAS_PRICE_WEI || "500000000"); // 0.5 gwei
const THIRTY_DAYS_SEC = 30 * 24 * 60 * 60;
const PUBLIC_FIXTURE_REPORT = process.env.PUBLIC_FIXTURE_REPORT === "true";

// Validate CLI env parameters BEFORE creating or funding wallets (closes L10)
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
  "function underlying() external view returns (address)",
  "function wrap(address to, uint256 amount) external returns (bytes32)",
  "function setOperator(address operator, uint48 until) external",
]);
const ORACLE_ABI = parseAbi([
  "function feed() external view returns (address)",
  "function getPriceE6() external view returns (uint64 priceE6, uint256 updatedAt, bool isChainlinkLive)",
]);
const RESERVE_ABI = parseAbi([
  "function vault() external view returns (address)",
]);
const VAULT_ABI = parseAbi([
  "function cUSDC() external view returns (address)",
  "function cWBNB() external view returns (address)",
  "function oracle() external view returns (address)",
  "function reserve() external view returns (address)",
  "function currentEpochId() external view returns (uint256)",
  "function getEpochSummary(uint256) external view returns (uint8 status, uint48 openedAt, uint48 closesAt, uint48 closedAt, uint64 clearingPriceE6, uint32 submissionCount, uint32 epochMinQuorum, bool quorumMet, uint64 clearedNetWbnb, uint64 clearedNetUsdc, uint64 reserveUsdcPaid, uint64 reserveWbnbPaid)",
  "function createSchedule(bytes32 encSliceBuyUsdc, bytes32 encSliceSellWbnb, bytes inputProof, uint16 totalSlices, uint256 startEpochId) external returns (uint256)",
  "function executeScheduleSlice(uint256 scheduleId) external",
  "function closeEpoch(uint256 epochId) external",
  "event TwapScheduleCreated(uint256 indexed scheduleId, address indexed owner, uint16 totalSlices, uint256 startEpochId)",
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const eqAddr = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();

function assert(cond, msg) {
  if (!cond) throw new Error(`TWAP ASSERTION FAILED: ${msg}`);
}

async function verifyPinnedDeployment(pub, deploy) {
  assert(Number(deploy.chainId) === PINNED_RELEASE.chainId, `Expected chainId 97, got ${deploy.chainId}`);
  for (const key of ["vault", "reserve", "oracle", "cUSDC", "usdcMock", "cWBNB", "wbnbMock", "chainlinkBnbUsd"]) {
    assert(eqAddr(deploy[key], PINNED_RELEASE[key]), `Manifest ${key} does not match pinned v2.1 release`);
  }
  const blk = await pub.getBlockNumber();
  const [vUsdc, vWbnb, vOracle, vReserve, rVault, cUsdcUnd, cWbnbUnd, oFeed] = await Promise.all([
    pub.readContract({ address: deploy.vault, abi: VAULT_ABI, functionName: "cUSDC", blockNumber: blk }),
    pub.readContract({ address: deploy.vault, abi: VAULT_ABI, functionName: "cWBNB", blockNumber: blk }),
    pub.readContract({ address: deploy.vault, abi: VAULT_ABI, functionName: "oracle", blockNumber: blk }),
    pub.readContract({ address: deploy.vault, abi: VAULT_ABI, functionName: "reserve", blockNumber: blk }),
    pub.readContract({ address: deploy.reserve, abi: RESERVE_ABI, functionName: "vault", blockNumber: blk }),
    pub.readContract({ address: deploy.cUSDC, abi: WRAPPER_ABI, functionName: "underlying", blockNumber: blk }),
    pub.readContract({ address: deploy.cWBNB, abi: WRAPPER_ABI, functionName: "underlying", blockNumber: blk }),
    pub.readContract({ address: deploy.oracle, abi: ORACLE_ABI, functionName: "feed", blockNumber: blk }),
  ]);
  assert(eqAddr(vUsdc, deploy.cUSDC), "vault.cUSDC mismatch");
  assert(eqAddr(vWbnb, deploy.cWBNB), "vault.cWBNB mismatch");
  assert(eqAddr(vOracle, deploy.oracle), "vault.oracle mismatch");
  assert(eqAddr(vReserve, deploy.reserve), "vault.reserve mismatch");
  assert(eqAddr(rVault, deploy.vault), "reserve.vault mismatch");
  assert(eqAddr(cUsdcUnd, deploy.usdcMock), "cUSDC.underlying mismatch");
  assert(eqAddr(cWbnbUnd, deploy.wbnbMock), "cWBNB.underlying mismatch");
  assert(eqAddr(oFeed, deploy.chainlinkBnbUsd), "oracle.feed mismatch");
}

function loadOrCreateRecoverableSigners(signersPath) {
  // Persists demo TWAP schedule owner keys locally outside git so active schedules remain recoverable/cancellable (closes M-02)
  if (signersPath && fs.existsSync(signersPath)) {
    const saved = JSON.parse(fs.readFileSync(signersPath, "utf8"));
    return {
      buyDao: privateKeyToAccount(saved.buyDaoPk),
      sellDesk: privateKeyToAccount(saved.sellDeskPk),
    };
  }
  const buyDaoPk = generatePrivateKey();
  const sellDeskPk = generatePrivateKey();
  const buyDao = privateKeyToAccount(buyDaoPk);
  const sellDesk = privateKeyToAccount(sellDeskPk);
  if (signersPath) {
    fs.mkdirSync(path.dirname(signersPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      signersPath,
      JSON.stringify(
        {
          createdAt: new Date().toISOString(),
          buyDaoAddress: buyDao.address,
          sellDeskAddress: sellDesk.address,
          buyDaoPk,
          sellDeskPk,
        },
        null,
        2
      ),
      { mode: 0o600 }
    );
  }
  return { buyDao, sellDesk };
}

function writeJournal(journalPath, state) {
  if (!journalPath) return;
  fs.mkdirSync(path.dirname(journalPath), { recursive: true });
  fs.writeFileSync(journalPath, JSON.stringify(state, null, 2));
}

async function sendAndWait(pub, wc, params) {
  const hash = await wc.writeContract({ gasPrice: TX_GAS_PRICE, ...params });
  const rec = await pub.waitForTransactionReceipt({ hash, confirmations: 1 });
  if (rec.status !== "success") throw new Error(`Reverted: ${hash}`);
  return rec;
}

function decodeCreatedScheduleEvent(receipt, vaultAddr, expectedOwner, expectedSlices) {
  for (const log of receipt.logs) {
    if (!eqAddr(log.address, vaultAddr)) continue;
    try {
      const dec = decodeEventLog({ abi: VAULT_ABI, data: log.data, topics: log.topics });
      if (dec.eventName === "TwapScheduleCreated") {
        assert(eqAddr(dec.args.owner, expectedOwner), `Owner mismatch in TwapScheduleCreated: ${dec.args.owner}`);
        assert(Number(dec.args.totalSlices) === expectedSlices, `Slice mismatch: ${dec.args.totalSlices}`);
        return {
          scheduleId: BigInt(dec.args.scheduleId),
          startEpochId: Number(dec.args.startEpochId),
          totalSlices: Number(dec.args.totalSlices),
        };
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
    if (bal > fee + parseEther("0.0001")) {
      const h = await wc.sendTransaction({ to: toAddr, value: bal - fee, gas: 21_000n, gasPrice: TX_GAS_PRICE });
      await pub.waitForTransactionReceipt({ hash: h, confirmations: 1 });
    }
  } catch {
    // non-fatal
  }
}

async function main() {
  const deploy = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "bsc-testnet.json"), "utf8"));
  const pk = process.env.DEPLOYER_PK || (process.env.BURNER_PATH ? JSON.parse(fs.readFileSync(process.env.BURNER_PATH, "utf8")).privateKey : "");
  if (!pk) throw new Error("Set DEPLOYER_PK or BURNER_PATH");

  const signersPath = process.env.TWAP_SIGNERS_PATH || "";
  const journalPath = process.env.TWAP_JOURNAL_PATH || "";

  const pub = createPublicClient({ chain: viemBscTestnet, transport: http(RPC_URL, { retryCount: 4 }) });
  assert((await pub.getChainId()) === 97, "RPC chainId != 97");
  await verifyPinnedDeployment(pub, deploy);

  const deployerAcc = privateKeyToAccount(pk);
  const deployerWc = createWalletClient({ account: deployerAcc, chain: viemBscTestnet, transport: http(RPC_URL, { retryCount: 4 }) });
  const nowBlk = await pub.getBlock();
  const operatorUntil = Number(nowBlk.timestamp) + THIRTY_DAYS_SEC;

  const [priceE6] = await pub.readContract({ address: deploy.oracle, abi: ORACLE_ABI, functionName: "getPriceE6" });

  const { buyDao, sellDesk } = loadOrCreateRecoverableSigners(signersPath);
  const buyWc = createWalletClient({ account: buyDao, chain: viemBscTestnet, transport: http(RPC_URL, { retryCount: 4 }) });
  const sellWc = createWalletClient({ account: sellDesk, chain: viemBscTestnet, transport: http(RPC_URL, { retryCount: 4 }) });

  const journal = {
    version: "2.1",
    vault: deploy.vault,
    totalSlices: TOTAL_SLICES,
    dripMode: DRIP_MODE,
    recoverableSignersPersisted: Boolean(signersPath),
    buySchedule: null,
    sellSchedule: null,
    drips: [],
  };

  const fundEth = parseEther(process.env.TWAP_FUND_ETH || "0.0022");
  try {
    for (const acc of [buyDao, sellDesk]) {
      const h = await deployerWc.sendTransaction({ to: acc.address, value: fundEth, gasPrice: TX_GAS_PRICE });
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

    // Pre-encrypt before reading the live epoch so agreed common startEpochId is fresh at broadcast (closes L-06)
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

    let currEp = await pub.readContract({ address: deploy.vault, abi: VAULT_ABI, functionName: "currentEpochId" });
    const epSum = await pub.readContract({ address: deploy.vault, abi: VAULT_ABI, functionName: "getEpochSummary", args: [currEp] });
    const latestBlk = await pub.getBlock();
    const remSec = Number(epSum[2]) - Number(latestBlk.timestamp);
    if (remSec < 40) {
      if (remSec > 0) await sleep((remSec + 3) * 1000);
      await sendAndWait(pub, deployerWc, { address: deploy.vault, abi: VAULT_ABI, functionName: "closeEpoch", args: [currEp] });
      currEp = await pub.readContract({ address: deploy.vault, abi: VAULT_ABI, functionName: "currentEpochId" });
    }

    // Agree on a common startEpochId (current fresh epoch when >=40s remain, or next epoch if DRIP_MODE==='none')
    const agreedStartEp = DRIP_MODE === "none" ? currEp + 1n : currEp;

    const recSchedBuy = await sendAndWait(pub, buyWc, {
      address: deploy.vault,
      abi: VAULT_ABI,
      functionName: "createSchedule",
      args: [encBuy.encryptedValues[0], encBuy.encryptedValues[1], encBuy.inputProof, TOTAL_SLICES, agreedStartEp],
    });
    const buyEvt = decodeCreatedScheduleEvent(recSchedBuy, deploy.vault, buyDao.address, TOTAL_SLICES);
    journal.buySchedule = {
      id: Number(buyEvt.scheduleId),
      startEpochId: buyEvt.startEpochId,
      totalSlices: buyEvt.totalSlices,
      owner: PUBLIC_FIXTURE_REPORT ? buyDao.address : "[redacted]",
      tx: recSchedBuy.transactionHash,
    };
    writeJournal(journalPath, journal);

    const freshEpForSell = await pub.readContract({ address: deploy.vault, abi: VAULT_ABI, functionName: "currentEpochId" });
    const sellStartEp = freshEpForSell > agreedStartEp ? freshEpForSell : agreedStartEp;
    const recSchedSell = await sendAndWait(pub, sellWc, {
      address: deploy.vault,
      abi: VAULT_ABI,
      functionName: "createSchedule",
      args: [encSell.encryptedValues[0], encSell.encryptedValues[1], encSell.inputProof, TOTAL_SLICES, sellStartEp],
    });
    const sellEvt = decodeCreatedScheduleEvent(recSchedSell, deploy.vault, sellDesk.address, TOTAL_SLICES);
    journal.sellSchedule = {
      id: Number(sellEvt.scheduleId),
      startEpochId: sellEvt.startEpochId,
      totalSlices: sellEvt.totalSlices,
      owner: PUBLIC_FIXTURE_REPORT ? sellDesk.address : "[redacted]",
      tx: recSchedSell.transactionHash,
    };
    writeJournal(journalPath, journal);

    if (DRIP_MODE === "one" || DRIP_MODE === "both") {
      const recDrip1 = await sendAndWait(pub, deployerWc, {
        address: deploy.vault,
        abi: VAULT_ABI,
        functionName: "executeScheduleSlice",
        args: [buyEvt.scheduleId],
      });
      journal.drips.push({ scheduleId: Number(buyEvt.scheduleId), tx: recDrip1.transactionHash });
      writeJournal(journalPath, journal);
    }
    if (DRIP_MODE === "both") {
      const recDrip2 = await sendAndWait(pub, deployerWc, {
        address: deploy.vault,
        abi: VAULT_ABI,
        functionName: "executeScheduleSlice",
        args: [sellEvt.scheduleId],
      });
      journal.drips.push({ scheduleId: Number(sellEvt.scheduleId), tx: recDrip2.transactionHash });
      writeJournal(journalPath, journal);
    }

    console.log(JSON.stringify(journal, null, 2));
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
