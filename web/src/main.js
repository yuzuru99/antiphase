import {
  createPublicClient,
  createWalletClient,
  custom,
  fallback,
  http,
  parseEther,
} from "viem";
import { bscTestnet as viemBscTestnet } from "viem/chains";
import { ZamaSDK, memoryStorage } from "@zama-fhe/sdk";
import { createConfig } from "@zama-fhe/sdk/viem";
import { bscTestnet as zamaBscTestnet } from "@zama-fhe/sdk/chains";
import { web as zamaWebRelayer } from "@zama-fhe/sdk/web";
import {
  BSC_TESTNET_CHAIN_ID,
  BSC_TESTNET_HEX,
  BSC_TESTNET_RPC,
  BSCSCAN_BASE,
  SOURCIFY_REPO_BASE,
  MAX_UINT64,
  EPOCH_STATUS_LABELS,
  ERC20_ABI,
  WRAPPER_ABI,
  ORACLE_ABI,
  RESERVE_ABI,
  VAULT_ABI,
  shortHex,
  isZeroHandle,
  isNonZeroAddress,
  isTxHash,
  escHtml,
  parseUnits6,
  fmtE6,
} from "./config.js";
import { initOscilloscope } from "./oscilloscope.js";

const THIRTY_DAYS_SEC = 30 * 24 * 60 * 60;
const DECRYPT_TIMEOUT_SEC = 3600;

const state = {
  deploy: null,
  wiringVerified: false,
  proof: null,
  hcu: null,
  publicClient: createPublicClient({
    chain: viemBscTestnet,
    transport: fallback([
      http(BSC_TESTNET_RPC, { retryCount: 2, retryDelay: 600 }),
      http("https://data-seed-prebsc-1-s1.bnbchain.org:8545", { retryCount: 2, retryDelay: 600 }),
    ]),
  }),
  walletClient: null,
  account: null,
  walletChainId: null,
  zamaSdk: null,
  priceE6: 0n,
  oracleUpdatedAt: 0,
  isChainlinkLive: false,
  lastSyncedBlock: 0n,
  chainClockOffset: 0,
  currentEpochId: 0,
  currentEpochClosesAt: 0,
  minActiveBuyUsdc: 10_000_000n,
  minActiveSellWbnb: 20_000n,
  inspectedEpochId: 1,
  inspectedEpoch: null,
  inspectedLoading: false,
  lookupScheduleId: null,
  mode: "single",
  side: "buy",
  busy: false,
  epochLoadSeq: 0,
  decryptSeq: 0,
  lastReceiptHandles: null,
};

const $ = (id) => document.getElementById(id);

function chainNowSec() {
  return Math.floor(Date.now() / 1000) + state.chainClockOffset;
}

function makeExplorerLinkNode(href, label) {
  const a = document.createElement("a");
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.className = "mono";
  a.textContent = label;
  return a;
}

/**
 * XSS-safe status banner builder: accepts a plain string or an array of
 * string | { tx: hash, label? } | { addr: address, label? } | { mono: text } segments.
 * Never assigns raw external strings to innerHTML (closes Web H2).
 */
function setBanner(content, tone = "info") {
  const el = $("status-banner");
  if (!el) return;
  el.className = `status-banner ${tone === "ok" ? "ok" : tone === "err" ? "err" : ""}`;
  el.textContent = "";

  const parts = Array.isArray(content) ? content : [content];
  for (const part of parts) {
    if (part == null) continue;
    if (typeof part === "string") {
      el.appendChild(document.createTextNode(part));
    } else if (part.tx && isTxHash(part.tx)) {
      el.appendChild(makeExplorerLinkNode(`${BSCSCAN_BASE}/tx/${part.tx}`, part.label || shortHex(part.tx, 10, 8)));
    } else if (part.addr && isNonZeroAddress(part.addr)) {
      el.appendChild(makeExplorerLinkNode(`${BSCSCAN_BASE}/address/${part.addr}`, part.label || shortHex(part.addr, 8, 6)));
    } else if (part.mono != null) {
      const span = document.createElement("span");
      span.className = "mono";
      span.textContent = String(part.mono);
      el.appendChild(span);
    }
  }
  el.classList.remove("hidden");
}

function txLinkHtml(hash, label = null) {
  if (!isTxHash(hash)) return `<span class="mono muted">${escHtml(label || "invalid tx")}</span>`;
  return `<a href="${BSCSCAN_BASE}/tx/${hash}" target="_blank" rel="noopener noreferrer" class="mono">${escHtml(
    label || shortHex(hash, 10, 8)
  )}</a>`;
}

function addrLinkHtml(addr, label = null) {
  if (!isNonZeroAddress(addr)) return `<span class="mono muted">${escHtml(label || "invalid addr")}</span>`;
  return `<a href="${BSCSCAN_BASE}/address/${addr}" target="_blank" rel="noopener noreferrer" class="mono">${escHtml(
    label || shortHex(addr, 8, 6)
  )}</a>`;
}

function parsePositiveIntString(raw, fieldName = "Epoch ID") {
  const s = String(raw ?? "").trim();
  if (!/^[1-9]\d*$/.test(s)) {
    throw new Error(`${fieldName} must be a positive integer.`);
  }
  const v = BigInt(s);
  if (v > (1n << 64n) - 1n) throw new Error(`${fieldName} is out of range.`);
  return v;
}

function setBusy(flag) {
  state.busy = Boolean(flag);
  const lockIds = [
    "input-amount",
    "input-slices",
    "btn-faucet-usdc",
    "btn-faucet-wbnb",
    "btn-approve-ops",
    "btn-revoke-ops",
    "btn-submit-intent",
    "btn-user-decrypt",
    "btn-grant-audit",
  ];
  for (const id of lockIds) {
    const el = $(id);
    if (!el) continue;
    if (flag) {
      el.disabled = true;
    }
  }
  document.querySelectorAll("[data-mode], [data-side], [data-bnb-eq]").forEach((b) => {
    b.disabled = Boolean(flag);
  });
  if (!flag) {
    syncWalletActionStates();
    updateComposerUI();
    updateEpochActionButtons();
  }
}

function clearReceiptOutput(msg = 'Enter an Epoch ID and click "READ CIPHERTEXT HANDLES".') {
  state.decryptSeq += 1;
  state.lastReceiptHandles = null;
  const box = $("receipt-output");
  if (!box) return;
  box.textContent = "";
  const title = document.createElement("div");
  title.className = "h-title";
  title.textContent = "POSITION & RECEIPT CIPHERTEXTS";
  const p = document.createElement("p");
  p.className = "muted";
  p.textContent = msg;
  box.append(title, p);
}

function switchTab(tabName) {
  document.querySelectorAll(".tab").forEach((t) => {
    const active = t.dataset.tab === tabName;
    t.classList.toggle("active", active);
    t.setAttribute("aria-selected", active ? "true" : "false");
  });
  document.querySelectorAll(".tab-panel").forEach((p) => {
    p.classList.toggle("active", p.id === `tab-${tabName}`);
  });
}

function getZamaSdk() {
  if (!state.walletClient || !state.account) {
    throw new Error("Connect a BSC Testnet wallet first.");
  }
  if (!state.zamaSdk) {
    const cfg = createConfig({
      chains: [zamaBscTestnet],
      publicClient: state.publicClient,
      walletClient: state.walletClient,
      relayers: {
        [zamaBscTestnet.id]: zamaWebRelayer({
          offloadWorker: "/encrypt.worker.js",
          timeout: 180_000,
        }),
      },
      storage: memoryStorage,
    });
    state.zamaSdk = new ZamaSDK(cfg);
  }
  return state.zamaSdk;
}

async function readWalletChainId() {
  if (!window.ethereum) return null;
  const hex = await window.ethereum.request({ method: "eth_chainId" });
  const parsed = Number.parseInt(hex, 16);
  state.walletChainId = Number.isFinite(parsed) ? parsed : null;
  return state.walletChainId;
}

async function ensureBscTestnet() {
  if (!window.ethereum) {
    throw new Error("No EVM wallet detected (install MetaMask, Rabby, or OKX Wallet).");
  }
  if ((await readWalletChainId()) === BSC_TESTNET_CHAIN_ID) return;

  try {
    await window.ethereum.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: BSC_TESTNET_HEX }],
    });
  } catch (err) {
    if (err.code === 4902) {
      await window.ethereum.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: BSC_TESTNET_HEX,
            chainName: "BNB Smart Chain Testnet",
            nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 },
            rpcUrls: [BSC_TESTNET_RPC],
            blockExplorerUrls: [BSCSCAN_BASE],
          },
        ],
      });
    } else {
      throw err;
    }
  }

  // Re-verify active wallet chain after switch/add (closes Web L2)
  const finalChain = await readWalletChainId();
  if (finalChain !== BSC_TESTNET_CHAIN_ID) {
    throw new Error(`Wallet is on Chain ID ${finalChain ?? "unknown"}; switch to BSC Testnet (97).`);
  }
}

function canWriteOnChain() {
  return Boolean(state.account && state.deploy && state.wiringVerified && !state.busy);
}

function syncWalletActionStates() {
  const ready = canWriteOnChain();
  [
    "btn-faucet-usdc",
    "btn-faucet-wbnb",
    "btn-approve-ops",
    "btn-revoke-ops",
    "btn-submit-intent",
    "btn-user-decrypt",
    "btn-grant-audit",
  ].forEach((id) => {
    const el = $(id);
    if (el) el.disabled = !ready;
  });
  updateEpochActionButtons();
}

async function connectWallet() {
  try {
    await ensureBscTestnet();
    const accounts = await window.ethereum.request({ method: "eth_requestAccounts" });
    const nextAcc = accounts?.[0];
    if (!nextAcc) return;
    bindWalletAccount(nextAcc);
    await refreshWalletReadiness();
    setBanner(["Wallet connected on BSC Testnet (Chain 97): ", { mono: shortHex(nextAcc, 10, 8) }], "ok");
  } catch (err) {
    setBanner(`Wallet connection error: ${err?.shortMessage || err?.message || "unknown error"}`, "err");
  }
}

function bindWalletAccount(addr) {
  const normalized = isNonZeroAddress(addr) ? addr : null;
  if (state.account && normalized && state.account.toLowerCase() === normalized.toLowerCase()) return;
  state.account = normalized;
  state.zamaSdk = null;
  state.walletClient = normalized
    ? createWalletClient({
        account: normalized,
        chain: viemBscTestnet,
        transport: custom(window.ethereum),
      })
    : null;

  // Immediately clear any previously decrypted plaintext receipts on identity switch (closes Web M2)
  clearReceiptOutput();

  const btn = $("btn-connect");
  if (btn) btn.textContent = normalized ? shortHex(normalized, 6, 4) : "Connect Wallet";

  if (normalized && $("receipt-trader-addr") && !$("receipt-trader-addr").value) {
    $("receipt-trader-addr").value = normalized;
  }
  syncWalletActionStates();
}

async function refreshWalletReadiness() {
  const el = $("wallet-readiness-text");
  if (!el) return;
  if (!state.account || !state.deploy) {
    el.textContent =
      "Read-only mode active. Connect a BSC Testnet wallet (Chain ID 97) to mint cUSDC/cWBNB, grant a 30-day operator approval to the verified AntiphaseVault, and execute live transactions.";
    return;
  }
  if (!state.wiringVerified) {
    el.textContent = "On-chain contract wiring verification failed or pending — write actions locked.";
    return;
  }

  try {
    const chainId = await readWalletChainId();
    if (chainId !== BSC_TESTNET_CHAIN_ID) {
      el.textContent = `Wallet ${shortHex(state.account)} is on Chain ID ${chainId ?? "?"} — switch to BSC Testnet (97) before signing.`;
      return;
    }

    const [opUsdc, opWbnb, hUsdc, hWbnb] = await Promise.all([
      state.publicClient.readContract({
        address: state.deploy.cUSDC,
        abi: WRAPPER_ABI,
        functionName: "isOperator",
        args: [state.account, state.deploy.vault],
      }),
      state.publicClient.readContract({
        address: state.deploy.cWBNB,
        abi: WRAPPER_ABI,
        functionName: "isOperator",
        args: [state.account, state.deploy.vault],
      }),
      state.publicClient.readContract({
        address: state.deploy.cUSDC,
        abi: WRAPPER_ABI,
        functionName: "confidentialBalanceOf",
        args: [state.account],
      }),
      state.publicClient.readContract({
        address: state.deploy.cWBNB,
        abi: WRAPPER_ABI,
        functionName: "confidentialBalanceOf",
        args: [state.account],
      }),
    ]);

    const usdcInit = !isZeroHandle(hUsdc);
    const wbnbInit = !isZeroHandle(hWbnb);
    el.textContent = "";
    el.append(
      document.createTextNode("Wallet "),
      Object.assign(document.createElement("span"), { className: "mono", textContent: shortHex(state.account) }),
      document.createTextNode(" · cUSDC: "),
      Object.assign(document.createElement("strong"), {
        className: usdcInit ? "text-sell" : "text-buy",
        textContent: usdcInit ? "Initialized" : "Mint Step 1",
      }),
      document.createTextNode(" · cWBNB: "),
      Object.assign(document.createElement("strong"), {
        className: wbnbInit ? "text-sell" : "text-buy",
        textContent: wbnbInit ? "Initialized" : "Mint Step 2",
      }),
      document.createTextNode(" · Vault Operator ("),
      Object.assign(document.createElement("span"), { className: "mono", textContent: shortHex(state.deploy.vault, 6, 4) }),
      document.createTextNode("): "),
      Object.assign(document.createElement("strong"), {
        className: opUsdc && opWbnb ? "text-sell" : "text-buy",
        textContent: opUsdc && opWbnb ? "Authorized" : "Approve Step 3",
      })
    );
  } catch (err) {
    el.textContent = `Connected ${shortHex(state.account)} (RPC sync pending: ${(err?.message || "").slice(0, 60)})`;
  }
}

/**
 * SIDE-INDEPENDENT balance preflight (closes Web H1):
 * Always queries BOTH operator flags and BOTH ERC-7984 balance handles in one uniform batch,
 * and always decrypts ALL initialized token handles together regardless of BUY / SELL / DECOY!
 * Side-specific sufficiency comparison happens strictly inside local browser memory afterwards.
 */
async function checkOperatorsAndUniformBalances(snap) {
  const [opUsdc, opWbnb, hUsdc, hWbnb] = await Promise.all([
    state.publicClient.readContract({
      address: state.deploy.cUSDC,
      abi: WRAPPER_ABI,
      functionName: "isOperator",
      args: [snap.account, state.deploy.vault],
    }),
    state.publicClient.readContract({
      address: state.deploy.cWBNB,
      abi: WRAPPER_ABI,
      functionName: "isOperator",
      args: [snap.account, state.deploy.vault],
    }),
    state.publicClient.readContract({
      address: state.deploy.cUSDC,
      abi: WRAPPER_ABI,
      functionName: "confidentialBalanceOf",
      args: [snap.account],
    }),
    state.publicClient.readContract({
      address: state.deploy.cWBNB,
      abi: WRAPPER_ABI,
      functionName: "confidentialBalanceOf",
      args: [snap.account],
    }),
  ]);

  if (!opUsdc || !opWbnb) {
    throw new Error("Please click '3. APPROVE 30D OP' first so AntiphaseVault can escrow cUSDC & cWBNB.");
  }

  const decryptItems = [];
  if (!isZeroHandle(hUsdc)) decryptItems.push({ encryptedValue: hUsdc, contractAddress: state.deploy.cUSDC });
  if (!isZeroHandle(hWbnb)) decryptItems.push({ encryptedValue: hWbnb, contractAddress: state.deploy.cWBNB });

  let balUsdc = 0n;
  let balWbnb = 0n;
  if (decryptItems.length > 0) {
    setBanner("Running side-independent balance preflight (both tokens decrypted uniformly; no gas)…");
    const sdk = getZamaSdk();
    // Narrow permit strictly to the two token contracts needed for balance preflight
    await sdk.permits.grantPermit([state.deploy.cUSDC, state.deploy.cWBNB]);
    const vals = await sdk.decryption.decryptValues(decryptItems);
    if (!isZeroHandle(hUsdc) && vals[hUsdc] !== undefined) balUsdc = BigInt(vals[hUsdc]);
    if (!isZeroHandle(hWbnb) && vals[hWbnb] !== undefined) balWbnb = BigInt(vals[hWbnb]);
  }

  // Local-only comparison after uniform network traffic completes
  if (snap.totalBuyNeed > 0n && balUsdc < snap.totalBuyNeed) {
    throw new Error(
      `Not enough cUSDC: order needs ${fmtE6(snap.totalBuyNeed, 6)}, balance is ${fmtE6(balUsdc, 6)}. Lower amount or click "1. MINT 2,000 cUSDC".`
    );
  }
  if (snap.totalSellNeed > 0n && balWbnb < snap.totalSellNeed) {
    throw new Error(
      `Not enough cWBNB: order needs ${fmtE6(snap.totalSellNeed, 6)}, balance is ${fmtE6(balWbnb, 6)}. Lower amount or click "2. MINT 5 cWBNB".`
    );
  }
}

async function sendTx(label, writeParams, expectedAccount = null) {
  await ensureBscTestnet();
  if (expectedAccount && (!state.account || state.account.toLowerCase() !== expectedAccount.toLowerCase())) {
    throw new Error("Active wallet changed during preparation; action aborted for safety.");
  }
  setBanner(`${label}: awaiting wallet signature…`);
  const hash = await state.walletClient.writeContract(writeParams);
  setBanner([`${label}: submitted `, { tx: hash }, ", waiting for BSC Testnet confirmation…"]);
  const receipt = await state.publicClient.waitForTransactionReceipt({ hash, confirmations: 1 });
  if (receipt.status !== "success") {
    throw new Error(`Transaction reverted on-chain (${hash})`);
  }
  return receipt;
}

async function handleFaucetUsdc() {
  if (!canWriteOnChain()) return;
  const acct = state.account;
  setBusy(true);
  try {
    const amt = 2_000_000_000n;
    await sendTx(
      "Step 1a (Mint 2,000 USDCMock)",
      { address: state.deploy.usdcMock, abi: ERC20_ABI, functionName: "mint", args: [acct, amt] },
      acct
    );
    const currentAllow = await state.publicClient.readContract({
      address: state.deploy.usdcMock,
      abi: ERC20_ABI,
      functionName: "allowance",
      args: [acct, state.deploy.cUSDC],
    });
    if (currentAllow < amt) {
      // Exact amount-limited approval (closes Web M8)
      await sendTx(
        "Step 1b (Approve 2,000 USDCMock to cUSDC wrapper)",
        { address: state.deploy.usdcMock, abi: ERC20_ABI, functionName: "approve", args: [state.deploy.cUSDC, amt] },
        acct
      );
    }
    const rec = await sendTx(
      "Step 1c (Wrap 2,000 USDCMock → cUSDC)",
      { address: state.deploy.cUSDC, abi: WRAPPER_ABI, functionName: "wrap", args: [acct, amt] },
      acct
    );
    setBanner(["Minted & wrapped 2,000 cUSDC into your encrypted ERC-7984 balance (", { tx: rec.transactionHash }, ")."], "ok");
    await refreshWalletReadiness();
  } catch (err) {
    setBanner(`cUSDC Faucet failed: ${err?.shortMessage || err?.message || "unknown error"}`, "err");
  } finally {
    setBusy(false);
  }
}

async function handleFaucetWbnb() {
  if (!canWriteOnChain()) return;
  const acct = state.account;
  setBusy(true);
  try {
    const amt = parseEther("5");
    await sendTx(
      "Step 2a (Mint 5 WBNBMock)",
      { address: state.deploy.wbnbMock, abi: ERC20_ABI, functionName: "mint", args: [acct, amt] },
      acct
    );
    const currentAllow = await state.publicClient.readContract({
      address: state.deploy.wbnbMock,
      abi: ERC20_ABI,
      functionName: "allowance",
      args: [acct, state.deploy.cWBNB],
    });
    if (currentAllow < amt) {
      await sendTx(
        "Step 2b (Approve 5 WBNBMock to cWBNB wrapper)",
        { address: state.deploy.wbnbMock, abi: ERC20_ABI, functionName: "approve", args: [state.deploy.cWBNB, amt] },
        acct
      );
    }
    const rec = await sendTx(
      "Step 2c (Wrap 5 WBNBMock → cWBNB)",
      { address: state.deploy.cWBNB, abi: WRAPPER_ABI, functionName: "wrap", args: [acct, amt] },
      acct
    );
    setBanner(["Minted & wrapped 5.00 cWBNB into your encrypted ERC-7984 balance (", { tx: rec.transactionHash }, ")."], "ok");
    await refreshWalletReadiness();
  } catch (err) {
    setBanner(`cWBNB Faucet failed: ${err?.shortMessage || err?.message || "unknown error"}`, "err");
  } finally {
    setBusy(false);
  }
}

async function handleApproveOperators() {
  if (!canWriteOnChain()) return;
  const acct = state.account;
  setBusy(true);
  try {
    // Bounded 30-day operator expiry instead of MAX_UINT48 (closes Web M8)
    const expiry = chainNowSec() + THIRTY_DAYS_SEC;
    await sendTx(
      `Step 3a (Authorize Vault ${shortHex(state.deploy.vault, 6, 4)} on cUSDC for 30d)`,
      { address: state.deploy.cUSDC, abi: WRAPPER_ABI, functionName: "setOperator", args: [state.deploy.vault, expiry] },
      acct
    );
    const rec = await sendTx(
      `Step 3b (Authorize Vault ${shortHex(state.deploy.vault, 6, 4)} on cWBNB for 30d)`,
      { address: state.deploy.cWBNB, abi: WRAPPER_ABI, functionName: "setOperator", args: [state.deploy.vault, expiry] },
      acct
    );
    setBanner(["AntiphaseVault authorized for 30 days on both cUSDC & cWBNB (", { tx: rec.transactionHash }, ")."], "ok");
    await refreshWalletReadiness();
  } catch (err) {
    setBanner(`Operator authorization failed: ${err?.shortMessage || err?.message || "unknown error"}`, "err");
  } finally {
    setBusy(false);
  }
}

async function handleRevokeOperators() {
  if (!canWriteOnChain()) return;
  const acct = state.account;
  setBusy(true);
  try {
    await sendTx(
      "Revoking Vault operator on cUSDC",
      { address: state.deploy.cUSDC, abi: WRAPPER_ABI, functionName: "setOperator", args: [state.deploy.vault, 0] },
      acct
    );
    const rec = await sendTx(
      "Revoking Vault operator on cWBNB",
      { address: state.deploy.cWBNB, abi: WRAPPER_ABI, functionName: "setOperator", args: [state.deploy.vault, 0] },
      acct
    );
    setBanner(["Vault operator authority revoked on both cUSDC & cWBNB (", { tx: rec.transactionHash }, ")."], "ok");
    await refreshWalletReadiness();
  } catch (err) {
    setBanner(`Revoke failed: ${err?.shortMessage || err?.message || "unknown error"}`, "err");
  } finally {
    setBusy(false);
  }
}

function isCurrentEpochWindowElapsed() {
  return state.currentEpochId > 0 && state.currentEpochClosesAt > 0 && chainNowSec() >= state.currentEpochClosesAt;
}

function updateComposerUI() {
  const lbl = $("lbl-amount");
  const unit = $("input-unit");
  const amtInput = $("input-amount");
  const estEl = $("input-estimate");
  const twapWrap = $("twap-slices-wrap");
  const twapHint = $("twap-total-hint");
  const quickPills = $("quick-amounts");
  const slicesVal = Math.max(2, Math.min(16, Math.floor(Number($("input-slices")?.value || 4))));
  const priceE6 = state.priceE6;

  twapWrap?.classList.toggle("hidden", state.mode !== "twap");
  quickPills?.classList.toggle("hidden", state.side === "decoy");

  let parsed = 0n;
  let parseErr = null;
  if (state.side !== "decoy") {
    try {
      parsed = parseUnits6(amtInput?.value || "0");
    } catch (e) {
      parseErr = e.message;
    }
  }

  if (state.side === "buy") {
    if (lbl) lbl.textContent = state.mode === "twap" ? "BUY SLICE PER EPOCH (cUSDC)" : "BUY SLICE AMOUNT (cUSDC)";
    if (unit) unit.textContent = "cUSDC";
    if (amtInput) amtInput.disabled = state.busy;
    if (parseErr) {
      if (estEl) estEl.textContent = parseErr;
    } else if (priceE6 > 0n) {
      const estWbnbE6 = (parsed * 1_000_000n) / priceE6;
      const belowMin = parsed > 0n && parsed < state.minActiveBuyUsdc;
      if (estEl) {
        estEl.textContent = belowMin
          ? `Est. ~${fmtE6(estWbnbE6, 6)} cWBNB · Note: below $${fmtE6(state.minActiveBuyUsdc, 0)} active quorum floor`
          : `Est. midpoint fill: ~${fmtE6(estWbnbE6, 6)} cWBNB @ $${fmtE6(priceE6, 2)}/BNB`;
      }
    } else if (estEl) {
      estEl.textContent = "Live Chainlink price unavailable";
    }
    if (twapHint) {
      const total = parsed * BigInt(slicesVal);
      twapHint.textContent =
        total > MAX_UINT64
          ? "Total exceeds uint64 confidential limit"
          : `Upfront encrypted escrow: ${fmtE6(total, 2)} cUSDC (${slicesVal} epochs)`;
    }
  } else if (state.side === "sell") {
    if (lbl) lbl.textContent = state.mode === "twap" ? "SELL SLICE PER EPOCH (cWBNB)" : "SELL SLICE AMOUNT (cWBNB)";
    if (unit) unit.textContent = "cWBNB";
    if (amtInput) amtInput.disabled = state.busy;
    if (parseErr) {
      if (estEl) estEl.textContent = parseErr;
    } else if (priceE6 > 0n) {
      const estUsdcE6 = (parsed * priceE6) / 1_000_000n;
      const belowMin = parsed > 0n && parsed < state.minActiveSellWbnb;
      if (estEl) {
        estEl.textContent = belowMin
          ? `Est. ~$${fmtE6(estUsdcE6, 2)} cUSDC · Note: below ${fmtE6(state.minActiveSellWbnb, 3)} cWBNB active quorum floor`
          : `Est. midpoint fill: ~$${fmtE6(estUsdcE6, 2)} cUSDC @ $${fmtE6(priceE6, 2)}/BNB`;
      }
    } else if (estEl) {
      estEl.textContent = "Live Chainlink price unavailable";
    }
    if (twapHint) {
      const total = parsed * BigInt(slicesVal);
      twapHint.textContent =
        total > MAX_UINT64
          ? "Total exceeds uint64 confidential limit"
          : `Upfront encrypted escrow: ${fmtE6(total, 4)} cWBNB (${slicesVal} epochs)`;
    }
  } else {
    if (lbl) lbl.textContent = "DECOY COVER TRAFFIC AMOUNT";
    if (unit) unit.textContent = "ENC(0, 0)";
    if (amtInput) {
      amtInput.value = "0";
      amtInput.disabled = true;
    }
    if (estEl) estEl.textContent = "Encrypts (0 cUSDC, 0 cWBNB): identical BscScan & RPC footprint to BUY/SELL";
    if (twapHint) twapHint.textContent = `Cover-traffic TWAP across ${slicesVal} epochs (0 tokens spent)`;
  }

  const btn = $("btn-submit-intent");
  if (btn) {
    if (state.mode === "single" && isCurrentEpochWindowElapsed()) {
      btn.textContent = `CLOSE ELAPSED EPOCH #${state.currentEpochId} & OPEN #${state.currentEpochId + 1}`;
    } else {
      btn.textContent =
        state.mode === "twap"
          ? `ENCRYPT & CREATE ${slicesVal}-EPOCH TWAP`
          : `ENCRYPT & SUBMIT TO EPOCH #${state.currentEpochId || "—"}`;
    }
  }
}

function updateSideChannelLens(side) {
  document.querySelectorAll("[data-lens]").forEach((b) => b.classList.toggle("active", b.dataset.lens === side));
  const tag = $("lens-side-tag");
  const inUsdc = $("lens-in-usdc");
  const inWbnb = $("lens-in-wbnb");
  const qDelta = $("lens-quorum-delta");
  const outFill = $("lens-out-fill");
  if (!tag || !inUsdc || !inWbnb || !outFill) return;

  const ep1Price = state.proof?.oracleSnapshot?.priceE6
    ? fmtE6(BigInt(state.proof.oracleSnapshot.priceE6), 6)
    : "463.427827";

  if (side === "buy") {
    tag.className = "text-buy";
    tag.textContent = "BUY ORDER (+1 QUORUM)";
    inUsdc.textContent = `${ep1Price} cUSDC`;
    inUsdc.className = "text-buy";
    inWbnb.textContent = "0.000000 cWBNB";
    inWbnb.className = "";
    if (qDelta) qDelta.textContent = "+1 distinct active";
    outFill.textContent = "1.000000 cWBNB";
    outFill.className = "text-sell";
  } else if (side === "sell") {
    tag.className = "text-sell";
    tag.textContent = "SELL ORDER (+1 QUORUM)";
    inUsdc.textContent = "0.000000 cUSDC";
    inUsdc.className = "";
    inWbnb.textContent = "1.000000 cWBNB";
    inWbnb.className = "text-sell";
    if (qDelta) qDelta.textContent = "+1 distinct active";
    outFill.textContent = `${ep1Price} cUSDC`;
    outFill.className = "text-buy";
  } else {
    tag.className = "text-danger";
    tag.textContent = "DECOY (+0 BELOW FLOOR)";
    inUsdc.textContent = "0.000000 cUSDC";
    inUsdc.className = "";
    inWbnb.textContent = "0.000000 cWBNB";
    inWbnb.className = "";
    if (qDelta) qDelta.textContent = "+0 (below min notional)";
    outFill.textContent = "0 (unchanged)";
    outFill.className = "text-dim";
  }
}

async function handleSubmitIntent() {
  if (!canWriteOnChain()) return;

  // Smart H-1 UX: if current single-slice epoch window elapsed, rotate cleanly instead of reverting!
  if (state.mode === "single" && isCurrentEpochWindowElapsed()) {
    await handleCloseEpoch(state.currentEpochId);
    return;
  }

  // Snapshot ALL composer inputs & identity at click time (closes Web M1)
  const snap = {
    account: state.account,
    mode: state.mode,
    side: state.side,
    rawAmountStr: String($("input-amount")?.value ?? "0"),
    rawSlicesStr: String($("input-slices")?.value ?? "4"),
    epochId: state.currentEpochId,
    closesAt: state.currentEpochClosesAt,
  };

  setBusy(true);
  try {
    if (snap.epochId <= 0) throw new Error("Epoch state not loaded yet.");
    if (snap.mode === "single" && chainNowSec() >= snap.closesAt) {
      throw new Error(`Epoch #${snap.epochId} submission window elapsed; close it first to open #${snap.epochId + 1}.`);
    }

    let scaled = 0n;
    if (snap.side !== "decoy") {
      scaled = parseUnits6(snap.rawAmountStr);
      if (scaled <= 0n) throw new Error("Enter a positive amount (>= 0.000001) or select DECOY (0, 0).");
    }

    let slices = 1;
    if (snap.mode === "twap") {
      const parsedSlices = Number(parsePositiveIntString(snap.rawSlicesStr, "TWAP slices"));
      if (parsedSlices < 2 || parsedSlices > 16) throw new Error("TWAP slices must be an integer between 2 and 16.");
      slices = parsedSlices;
    }

    const totalScaled = scaled * BigInt(slices);
    if (totalScaled > MAX_UINT64) {
      throw new Error("Total escrowed amount (slice × epochs) exceeds uint64 confidential limit.");
    }

    snap.buySlice = snap.side === "buy" ? scaled : 0n;
    snap.sellSlice = snap.side === "sell" ? scaled : 0n;
    snap.totalBuyNeed = snap.buySlice * BigInt(slices);
    snap.totalSellNeed = snap.sellSlice * BigInt(slices);

    // Uniform side-independent operator + balance preflight (closes Web H1)
    await checkOperatorsAndUniformBalances(snap);

    if (!state.account || state.account.toLowerCase() !== snap.account.toLowerCase()) {
      throw new Error("Wallet changed during preflight; submission cancelled.");
    }

    setBanner("Generating FHE ciphertexts & ZKPoK in browser via Zama SDK…");
    const sdk = getZamaSdk();
    const { encryptedValues, inputProof } = await sdk.encrypt({
      values: [
        { value: snap.buySlice, type: "euint64" },
        { value: snap.sellSlice, type: "euint64" },
      ],
      contractAddress: state.deploy.vault,
      userAddress: snap.account,
    });

    if (snap.mode === "single") {
      const rec = await sendTx(
        `Submitting encrypted ${snap.side.toUpperCase()} slice to Epoch #${snap.epochId}`,
        {
          address: state.deploy.vault,
          abi: VAULT_ABI,
          functionName: "submitIntent",
          args: [BigInt(snap.epochId), encryptedValues[0], encryptedValues[1], inputProof],
        },
        snap.account
      );
      setBanner(
        [
          `Included in Epoch #${snap.epochId} (`,
          { tx: rec.transactionHash },
          ") · gasUsed: ",
          { mono: String(rec.gasUsed) },
          " · logs: ",
          { mono: String(rec.logs.length) },
          ". Verify credited position in Audit tab.",
        ],
        "ok"
      );
    } else {
      // Schedule starts on current epoch if open, or next epoch if current window already elapsed
      const startEpoch = chainNowSec() >= snap.closesAt ? snap.epochId + 1 : snap.epochId;
      const rec = await sendTx(
        `Creating ${slices}-epoch encrypted TWAP schedule (from Ep #${startEpoch})`,
        {
          address: state.deploy.vault,
          abi: VAULT_ABI,
          functionName: "createSchedule",
          args: [encryptedValues[0], encryptedValues[1], inputProof, slices, BigInt(startEpoch)],
        },
        snap.account
      );
      setBanner(
        [`Encrypted ${slices}-epoch TWAP schedule created starting Epoch #${startEpoch} (`, { tx: rec.transactionHash }, ")."],
        "ok"
      );
    }

    await refreshChainState();
    await loadInspectedEpoch(state.inspectedEpochId);
    await loadSchedules();
  } catch (err) {
    setBanner(`Submission failed: ${err?.shortMessage || err?.message || "unknown error"}`, "err");
  } finally {
    setBusy(false);
  }
}

async function handleCloseEpoch(explicitEpochId = null) {
  if (!canWriteOnChain()) return;
  const targetId = explicitEpochId ?? state.inspectedEpoch?.epochId;
  if (!targetId) return;
  const acct = state.account;
  setBusy(true);
  try {
    const rec = await sendTx(
      `Closing Epoch #${targetId} (homomorphic CoW netting)`,
      { address: state.deploy.vault, abi: VAULT_ABI, functionName: "closeEpoch", args: [BigInt(targetId)] },
      acct
    );
    await refreshChainState();
    await loadInspectedEpoch(targetId);
    setBanner(
      state.inspectedEpoch?.status === 3
        ? [`Epoch #${targetId} closed below quorum (`, { tx: rec.transactionHash }, "). Skip step 2 and claim your full refund."]
        : [`Epoch #${targetId} closed for Zama KMS public decryption (`, { tx: rec.transactionHash }, "). Next epoch auto-opened."],
      "ok"
    );
  } catch (err) {
    setBanner(`closeEpoch failed: ${err?.shortMessage || err?.message || "unknown error"}`, "err");
  } finally {
    setBusy(false);
  }
}

async function handleFinalizeEpoch() {
  if (!canWriteOnChain() || !state.inspectedEpoch) return;
  const targetId = state.inspectedEpoch.epochId;
  const acct = state.account;
  setBusy(true);
  try {
    const handles = await state.publicClient.readContract({
      address: state.deploy.vault,
      abi: VAULT_ABI,
      functionName: "getEpochDecryptHandles",
      args: [BigInt(targetId)],
    });

    setBanner("Requesting threshold public decryption proof from Zama Testnet KMS relayer…");
    const t0 = Date.now();
    const sdk = getZamaSdk();
    const { clearValues, abiEncodedClearValues, decryptionProof } = await sdk.decryption.decryptPublicValues([...handles]);
    const ms = Date.now() - t0;

    setBanner(
      `Zama KMS proof received in ${(ms / 1000).toFixed(1)}s (quorum=${clearValues[handles[0]]}, netWbnb=${clearValues[handles[1]]}, netUsdc=${clearValues[handles[2]]}). Submitting finalizeEpoch…`
    );

    const rec = await sendTx(
      `Finalizing Epoch #${targetId} with KMS proof`,
      {
        address: state.deploy.vault,
        abi: VAULT_ABI,
        functionName: "finalizeEpoch",
        args: [BigInt(targetId), abiEncodedClearValues, decryptionProof],
      },
      acct
    );
    await refreshChainState();
    await loadInspectedEpoch(targetId);
    setBanner(
      state.inspectedEpoch?.status === 3
        ? [`Epoch #${targetId}: KMS proof verified, but fewer than ${state.inspectedEpoch.minQuorum} active wallets met the notional floor (`, { tx: rec.transactionHash }, "). Claim your full refund."]
        : [`Epoch #${targetId} finalized & KMS proof verified on-chain (`, { tx: rec.transactionHash }, ")!"],
      "ok"
    );
  } catch (err) {
    setBanner(`finalizeEpoch failed: ${err?.shortMessage || err?.message || "unknown error"}`, "err");
  } finally {
    setBusy(false);
  }
}

async function handleAbortEpoch() {
  if (!canWriteOnChain() || !state.inspectedEpoch) return;
  const ep = state.inspectedEpoch;
  const targetId = ep.epochId;
  const acct = state.account;
  setBusy(true);
  try {
    const nowSec = chainNowSec();
    const isKmsTimeout = ep.status === 1 && ep.closedAt > 0 && nowSec >= ep.closedAt + DECRYPT_TIMEOUT_SEC;
    const isStaleOracle = ep.status === 0 && nowSec >= ep.closesAt && !state.isChainlinkLive;

    if (isKmsTimeout) {
      const rec = await sendTx(
        `Aborting stalled Epoch #${targetId} (1h KMS timeout escape hatch)`,
        { address: state.deploy.vault, abi: VAULT_ABI, functionName: "abortStaleEpoch", args: [BigInt(targetId)] },
        acct
      );
      await refreshChainState();
      await loadInspectedEpoch(targetId);
      setBanner([`Epoch #${targetId} aborted via 1h KMS timeout escape hatch (`, { tx: rec.transactionHash }, "). 100% refunds claimable."], "ok");
    } else if (isStaleOracle) {
      const rec = await sendTx(
        `Aborting Epoch #${targetId} on stale Chainlink oracle`,
        { address: state.deploy.vault, abi: VAULT_ABI, functionName: "abortEpochOnStaleOracle", args: [BigInt(targetId)] },
        acct
      );
      await refreshChainState();
      await loadInspectedEpoch(targetId);
      setBanner([`Epoch #${targetId} aborted cleanly on stale oracle (`, { tx: rec.transactionHash }, "). Next epoch opened & refunds claimable."], "ok");
    } else {
      throw new Error("Epoch is not eligible for 1h KMS timeout abort or stale-oracle abort.");
    }
  } catch (err) {
    setBanner(`Abort failed: ${err?.shortMessage || err?.message || "unknown error"}`, "err");
  } finally {
    setBusy(false);
  }
}

async function handleClaimEpoch() {
  if (!canWriteOnChain() || !state.inspectedEpoch) return;
  const targetId = state.inspectedEpoch.epochId;
  const acct = state.account;
  setBusy(true);
  try {
    const rec = await sendTx(
      `Claiming encrypted fill/refund for Epoch #${targetId}`,
      { address: state.deploy.vault, abi: VAULT_ABI, functionName: "claim", args: [BigInt(targetId)] },
      acct
    );
    setBanner(
      [`Epoch #${targetId} claimed (`, { tx: rec.transactionHash }, ") · gasUsed: ", { mono: String(rec.gasUsed) }, "."],
      "ok"
    );
    await loadInspectedEpoch(targetId);
  } catch (err) {
    setBanner(`Claim failed: ${err?.shortMessage || err?.message || "unknown error"}`, "err");
  } finally {
    setBusy(false);
  }
}

async function handleLoadReceiptHandles() {
  if (!state.deploy) return;
  clearReceiptOutput("Loading ciphertext handles…");
  const box = $("receipt-output");
  try {
    const epId = parsePositiveIntString($("receipt-epoch-id")?.value, "Epoch ID");
    const trader = ($("receipt-trader-addr")?.value || state.account || "").trim();
    if (!isNonZeroAddress(trader)) {
      throw new Error("Enter a valid non-zero 0x trader address (or connect your wallet).");
    }

    const res = await state.publicClient.readContract({
      address: state.deploy.vault,
      abi: VAULT_ABI,
      functionName: "getPositionHandles",
      args: [epId, trader],
    });
    const [initialized, claimed, hBuy, hSell, hOutUsdc, hOutWbnb] = res;
    state.lastReceiptHandles = { epId, trader, initialized, claimed, hBuy, hSell, hOutUsdc, hOutWbnb };

    box.textContent = "";
    const title = document.createElement("div");
    title.className = "h-title";
    title.textContent = `EPOCH #${epId.toString()} · ${shortHex(trader)} (${initialized ? (claimed ? "CLAIMED — ALL 4 HANDLES GRANTABLE" : "PENDING CLAIM — INPUT HANDLES ONLY") : "NO POSITION"})`;
    box.appendChild(title);

    const rows = [
      ["Input buyUsdc handle", shortHex(hBuy, 14, 10)],
      ["Input sellWbnb handle", shortHex(hSell, 14, 10)],
      ["Claimed cUSDC receipt", claimed ? shortHex(hOutUsdc, 14, 10) : "Not claimed yet"],
      ["Claimed cWBNB receipt", claimed ? shortHex(hOutWbnb, 14, 10) : "Not claimed yet"],
    ];
    for (const [k, v] of rows) {
      const row = document.createElement("div");
      row.className = "handle-row";
      const sp = document.createElement("span");
      sp.textContent = k;
      const cd = document.createElement("code");
      cd.textContent = v;
      row.append(sp, cd);
      box.appendChild(row);
    }

    const decBox = document.createElement("div");
    decBox.id = "receipt-decrypted-box";
    decBox.className = "mt-12";
    box.appendChild(decBox);
  } catch (err) {
    clearReceiptOutput(err?.shortMessage || err?.message || "Could not load handles.");
  }
}

async function handleUserDecrypt() {
  if (!canWriteOnChain()) return;
  if (!state.lastReceiptHandles || !state.lastReceiptHandles.initialized) {
    await handleLoadReceiptHandles();
  }
  const h = state.lastReceiptHandles;
  if (!h || !h.initialized) {
    setBanner("No position found for that trader and epoch.", "err");
    return;
  }

  const reqSeq = ++state.decryptSeq;
  const reqAccount = state.account;
  setBusy(true);
  try {
    setBanner("Sign EIP-712 permit in your wallet to decrypt authorized handles via Zama KMS…");
    const sdk = getZamaSdk();
    const items = [
      { encryptedValue: h.hBuy, contractAddress: state.deploy.vault },
      { encryptedValue: h.hSell, contractAddress: state.deploy.vault },
    ];
    if (h.claimed && !isZeroHandle(h.hOutUsdc) && !isZeroHandle(h.hOutWbnb)) {
      items.push({ encryptedValue: h.hOutUsdc, contractAddress: state.deploy.vault });
      items.push({ encryptedValue: h.hOutWbnb, contractAddress: state.deploy.vault });
    }
    const vals = await sdk.decryption.decryptValues(items);

    // Stale async response protection (closes Web M2)
    if (reqSeq !== state.decryptSeq || !state.account || state.account.toLowerCase() !== reqAccount.toLowerCase()) {
      return;
    }

    for (const item of items) {
      if (vals[item.encryptedValue] === undefined) {
        throw new Error("KMS response omitted one or more requested ciphertext handles.");
      }
    }

    const outEl = $("receipt-decrypted-box");
    if (outEl) {
      outEl.textContent = "";
      const fp = document.createElement("div");
      fp.className = "privacy-footprint";
      const rows = [
        ["Decrypted BUY Input", `${fmtE6(BigInt(vals[h.hBuy]), 6)} cUSDC`, "text-buy"],
        ["Decrypted SELL Input", `${fmtE6(BigInt(vals[h.hSell]), 6)} cWBNB`, "text-sell"],
      ];
      if (h.claimed && !isZeroHandle(h.hOutUsdc) && !isZeroHandle(h.hOutWbnb)) {
        rows.push(["Decrypted Claimed cUSDC", `${fmtE6(BigInt(vals[h.hOutUsdc]), 6)} cUSDC`, ""]);
        rows.push(["Decrypted Claimed cWBNB", `${fmtE6(BigInt(vals[h.hOutWbnb]), 6)} cWBNB`, ""]);
      }
      for (const [k, v, cls] of rows) {
        const row = document.createElement("div");
        row.className = "fp-row";
        const sp = document.createElement("span");
        sp.textContent = k;
        const st = document.createElement("strong");
        st.className = `mono ${cls}`;
        st.textContent = v;
        row.append(sp, st);
        fp.appendChild(row);
      }
      outEl.appendChild(fp);
    }
    setBanner("Authorized EIP-712 decryption succeeded via live Zama KMS!", "ok");
  } catch (err) {
    setBanner(`ACL / Decryption rejected by Zama KMS: ${err?.shortMessage || err?.message || "unknown error"}`, "err");
  } finally {
    setBusy(false);
  }
}

async function handleGrantAudit() {
  if (!canWriteOnChain()) return;
  const acct = state.account;
  setBusy(true);
  try {
    const epId = parsePositiveIntString($("audit-epoch-id")?.value, "Epoch ID");
    const auditor = ($("audit-address")?.value || "").trim();
    if (!isNonZeroAddress(auditor)) {
      throw new Error("Enter a valid non-zero 0x auditor wallet address.");
    }
    const rec = await sendTx(
      `Granting scoped Epoch #${epId.toString()} audit ACL to ${shortHex(auditor)}`,
      { address: state.deploy.vault, abi: VAULT_ABI, functionName: "grantAuditAccess", args: [epId, auditor] },
      acct
    );
    setBanner(
      [`Scoped audit access granted for Epoch #${epId.toString()} current handles (`, { tx: rec.transactionHash }, "). Re-grant after claiming if unclaimed."],
      "ok"
    );
  } catch (err) {
    setBanner(`grantAuditAccess failed: ${err?.shortMessage || err?.message || "unknown error"}`, "err");
  } finally {
    setBusy(false);
  }
}

function updateEpochStepper(status) {
  const pills = document.querySelectorAll("#epoch-stepper .step-pill");
  const activeIdx = status === 0 ? 0 : status === 1 ? 1 : 3;
  pills.forEach((pill, i) => {
    pill.classList.remove("active", "done");
    if (i < activeIdx) pill.classList.add("done");
    else if (i === activeIdx) pill.classList.add(status >= 2 ? "done" : "active");
  });
}

function updateEpochActionButtons() {
  const ep = state.inspectedEpoch;
  const ready = canWriteOnChain() && !state.inspectedLoading && Boolean(ep && ep.openedAt > 0);
  const nowSec = chainNowSec();

  const btnClose = $("btn-close-epoch");
  const btnFin = $("btn-finalize-epoch");
  const btnClaim = $("btn-claim-epoch");
  const btnAbort = $("btn-abort-epoch");

  if (!ready || !ep) {
    if (btnClose) btnClose.disabled = true;
    if (btnFin) btnFin.disabled = true;
    if (btnClaim) btnClaim.disabled = true;
    if (btnAbort) btnAbort.disabled = true;
    return;
  }

  const status = Number(ep.status);
  const elapsed = nowSec >= Number(ep.closesAt) + 2;
  const kmsTimedOut = status === 1 && ep.closedAt > 0 && nowSec >= Number(ep.closedAt) + DECRYPT_TIMEOUT_SEC;
  const staleOracleAbortable = status === 0 && elapsed && !state.isChainlinkLive;

  if (btnClose) btnClose.disabled = !(status === 0 && elapsed && (ep.submissionCount < ep.minQuorum || state.isChainlinkLive));
  if (btnFin) btnFin.disabled = status !== 1;
  if (btnClaim) btnClaim.disabled = status !== 2 && status !== 3;
  if (btnAbort) {
    btnAbort.disabled = !(kmsTimedOut || staleOracleAbortable);
    btnAbort.textContent = kmsTimedOut
      ? "ABORT (1H KMS TIMEOUT)"
      : staleOracleAbortable
      ? "ABORT (STALE ORACLE)"
      : "ABORT TIMEOUT / STALE";
  }
}

function clearEpochInspectorDisplay(label = "Loading…") {
  state.inspectedEpoch = null;
  if ($("ep-status")) $("ep-status").textContent = label;
  ["ep-subs", "ep-price", "ep-quorum", "ep-net-wbnb", "ep-net-usdc", "ep-h-buy", "ep-h-sell", "ep-h-pub"].forEach((id) => {
    if ($(id)) $(id).textContent = "—";
  });
  updateEpochActionButtons();
}

async function loadInspectedEpoch(epochId) {
  if (!state.deploy) return;
  const seq = ++state.epochLoadSeq;
  const parsed = Math.max(1, Math.floor(Number(epochId) || 1));
  state.inspectedEpochId = parsed;
  state.inspectedLoading = true;
  if ($("inspect-epoch-id")) $("inspect-epoch-id").value = String(parsed);

  // Clear stale metadata while loading (closes Web L1)
  clearEpochInspectorDisplay("Loading…");

  document.querySelectorAll("[data-jump-ep]").forEach((b) => {
    b.classList.toggle("active", Number(b.dataset.jumpEp) === parsed);
  });
  const curBtn = $("btn-load-current");
  if (curBtn) {
    curBtn.classList.toggle("active", parsed === state.currentEpochId);
    curBtn.textContent = `CURRENT #${state.currentEpochId || "—"}`;
  }

  try {
    const [sum, ciph] = await Promise.all([
      state.publicClient.readContract({
        address: state.deploy.vault,
        abi: VAULT_ABI,
        functionName: "getEpochSummary",
        args: [BigInt(parsed)],
      }),
      state.publicClient.readContract({
        address: state.deploy.vault,
        abi: VAULT_ABI,
        functionName: "getEpochCiphertexts",
        args: [BigInt(parsed)],
      }),
    ]);

    if (seq !== state.epochLoadSeq) return;
    state.inspectedLoading = false;

    const openedAt = Number(sum[1]);
    if (openedAt === 0) {
      clearEpochInspectorDisplay(`Epoch #${parsed} not opened`);
      return;
    }

    const ep = {
      epochId: parsed,
      status: Number(sum[0]),
      openedAt,
      closesAt: Number(sum[2]),
      closedAt: Number(sum[3]),
      clearingPriceE6: BigInt(sum[4]),
      submissionCount: Number(sum[5]),
      minQuorum: Number(sum[6]),
      quorumMet: Boolean(sum[7]),
      clearedNetWbnb: BigInt(sum[8]),
      clearedNetUsdc: BigInt(sum[9]),
      reserveUsdcPaid: BigInt(sum[10]),
      reserveWbnbPaid: BigInt(sum[11]),
    };
    state.inspectedEpoch = ep;
    updateEpochStepper(ep.status);

    const statusLabel = EPOCH_STATUS_LABELS[ep.status] || `Status ${ep.status}`;
    const badgeClass = ep.status === 2 ? "badge-ok" : ep.status === 3 ? "badge-abort" : "badge-warn";
    const stEl = $("ep-status");
    if (stEl) {
      stEl.textContent = "";
      const b = document.createElement("span");
      b.className = `badge ${badgeClass}`;
      b.textContent = statusLabel;
      stEl.appendChild(b);
    }
    $("ep-subs").textContent = `${ep.submissionCount} tx`;
    $("ep-price").textContent =
      ep.clearingPriceE6 > 0n ? `$${fmtE6(ep.clearingPriceE6, 4)} / BNB` : "Snaps at closeEpoch";
    $("ep-quorum").textContent =
      ep.status >= 2
        ? `${ep.quorumMet ? "MET" : "NOT MET"} (min k=${ep.minQuorum})`
        : `Encrypted k ≥ ${ep.minQuorum}`;
    $("ep-net-wbnb").textContent =
      ep.status === 2 ? `${fmtE6(ep.clearedNetWbnb, 6)} cWBNB` : ep.status === 3 ? "0 (Masked Abort)" : "Encrypted";
    $("ep-net-usdc").textContent =
      ep.status === 2 ? `${fmtE6(ep.clearedNetUsdc, 2)} cUSDC` : ep.status === 3 ? "0 (Masked Abort)" : "Encrypted";

    $("ep-h-buy").textContent = shortHex(ciph[0], 14, 10);
    $("ep-h-sell").textContent = shortHex(ciph[1], 14, 10);
    $("ep-h-pub").textContent = isZeroHandle(ciph[3])
      ? "Pending closeEpoch"
      : `${shortHex(ciph[3], 8, 4)} | ${shortHex(ciph[4], 8, 4)} | ${shortHex(ciph[5], 8, 4)}`;

    updateEpochActionButtons();
  } catch {
    if (seq !== state.epochLoadSeq) return;
    state.inspectedLoading = false;
    clearEpochInspectorDisplay("RPC load failed");
  }
}

async function renderScheduleCard(id) {
  const sc = await state.publicClient.readContract({
    address: state.deploy.vault,
    abi: VAULT_ABI,
    functionName: "schedules",
    args: [BigInt(id)],
  });
  const owner = sc[0];
  const active = sc[1];
  const totalSlices = Number(sc[2]);
  const execSlices = Number(sc[3]);
  const nextEpochId = Number(sc[4]);
  const pct = totalSlices > 0 ? Math.round((execSlices / totalSlices) * 100) : 0;
  const elapsed = isCurrentEpochWindowElapsed();
  const due = active && state.currentEpochId >= nextEpochId && !elapsed;
  const isOwner = state.account && owner.toLowerCase() === state.account.toLowerCase();

  return {
    active,
    html: `
      <div class="sched-card mono">
        <div class="sched-top">
          <span class="sched-id">SCHEDULE #${String(id).padStart(2, "0")} &middot; ENCRYPTED TWAP</span>
          <span class="sched-owner">${addrLinkHtml(owner)}</span>
        </div>
        <div class="sched-meta">
          <span>EPOCH ${execSlices}/${totalSlices} (${pct}% COMPLETE)</span>
          <span>NEXT: EP #${nextEpochId}</span>
        </div>
        <div class="sched-bar-track">
          <div class="sched-bar-fill ${due ? "gold" : ""}" style="width:${pct}%"></div>
        </div>
        <div class="sched-actions">
          <span class="${active ? (due ? "text-sell" : "text-buy") : "text-dim"}">
            ${
              active
                ? due
                  ? state.account
                    ? "DUE NOW · READY TO DRIP"
                    : "DUE NOW · CONNECT TO DRIP"
                  : elapsed && state.currentEpochId >= nextEpochId
                  ? `WINDOW ELAPSED · CLOSE EP #${state.currentEpochId} FIRST`
                  : `ACTIVE · READY EP #${nextEpochId}`
                : "COMPLETED / CANCELLED"
            }
          </span>
          <div>
            ${
              due && canWriteOnChain()
                ? `<button class="btn-micro mono" data-drip-id="${id}" type="button">EXECUTE SLICE</button>`
                : ""
            }
            ${
              active && isOwner && canWriteOnChain()
                ? `<button class="btn-micro mono" data-cancel-id="${id}" type="button">CANCEL</button>`
                : ""
            }
          </div>
        </div>
      </div>
    `,
  };
}

async function loadSchedules() {
  const wrap = $("schedules-list");
  if (!wrap || !state.deploy) return;
  try {
    const nextId = Number(
      await state.publicClient.readContract({
        address: state.deploy.vault,
        abi: VAULT_ABI,
        functionName: "nextScheduleId",
      })
    );
    const total = Math.max(0, nextId - 1);
    const badge = $("schedule-count-badge");

    if (total === 0) {
      if (badge) {
        badge.textContent = "0 LIVE ON-CHAIN";
        badge.className = "dsp-tag tag-warn mono";
      }
      wrap.textContent = "";
      const empty = document.createElement("div");
      empty.className = "sched-empty mono";
      empty.textContent = "No recurring TWAP schedules yet. Switch Order Composer to TWAP to escrow a multi-epoch encrypted wave.";
      wrap.appendChild(empty);
      return;
    }

    let ids = [];
    if (state.lookupScheduleId != null) {
      if (state.lookupScheduleId >= 1 && state.lookupScheduleId <= total) {
        ids = [state.lookupScheduleId];
      } else {
        wrap.textContent = "";
        const empty = document.createElement("div");
        empty.className = "sched-empty mono";
        empty.textContent = `Schedule #${state.lookupScheduleId} not found (valid range: 1–${total}).`;
        wrap.appendChild(empty);
        return;
      }
    } else {
      const start = Math.max(1, total - 5);
      for (let id = total; id >= start; id--) ids.push(id);
    }

    const rendered = await Promise.all(ids.map((id) => renderScheduleCard(id)));
    const activeCount = rendered.filter((r) => r.active).length;

    if (badge) {
      badge.textContent =
        state.lookupScheduleId != null
          ? `LOOKUP #${state.lookupScheduleId} / ${total}`
          : `${activeCount} ACTIVE / ${total} TOTAL`;
      badge.className = activeCount > 0 ? "dsp-tag tag-ok mono" : "dsp-tag tag-warn mono";
    }

    wrap.innerHTML = rendered.map((r) => r.html).join("");

    wrap.querySelectorAll("[data-drip-id]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!canWriteOnChain()) return;
        const acct = state.account;
        setBusy(true);
        try {
          const rec = await sendTx(
            `Executing TWAP schedule #${btn.dataset.dripId} slice`,
            {
              address: state.deploy.vault,
              abi: VAULT_ABI,
              functionName: "executeScheduleSlice",
              args: [BigInt(btn.dataset.dripId)],
            },
            acct
          );
          setBanner([`TWAP slice dripped into Epoch #${state.currentEpochId} (`, { tx: rec.transactionHash }, ")."], "ok");
          await loadSchedules();
          await loadInspectedEpoch(state.currentEpochId);
        } catch (err) {
          setBanner(`Slice execution failed: ${err?.shortMessage || err?.message || "unknown error"}`, "err");
        } finally {
          setBusy(false);
        }
      });
    });

    wrap.querySelectorAll("[data-cancel-id]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!canWriteOnChain()) return;
        const acct = state.account;
        setBusy(true);
        try {
          const rec = await sendTx(
            `Cancelling TWAP schedule #${btn.dataset.cancelId}`,
            {
              address: state.deploy.vault,
              abi: VAULT_ABI,
              functionName: "cancelSchedule",
              args: [BigInt(btn.dataset.cancelId)],
            },
            acct
          );
          setBanner(["TWAP schedule cancelled & remaining encrypted balance refunded (", { tx: rec.transactionHash }, ")."], "ok");
          await loadSchedules();
        } catch (err) {
          setBanner(`Cancel failed: ${err?.shortMessage || err?.message || "unknown error"}`, "err");
        } finally {
          setBusy(false);
        }
      });
    });
  } catch (err) {
    wrap.textContent = "";
    const empty = document.createElement("div");
    empty.className = "sched-empty mono";
    empty.textContent = `Could not load schedules: ${err?.message || "RPC error"}`;
    wrap.appendChild(empty);
  }
}

/**
 * Verifies that manifest addresses are non-zero, chainId == 97, and on-chain Vault immutable pointers
 * match the manifest before enabling any write or approval action (closes Web M8).
 */
async function verifyOnChainWiring() {
  const badge = $("wiring-verified-badge");
  const d = state.deploy;
  if (!d || Number(d.chainId) !== BSC_TESTNET_CHAIN_ID) {
    state.wiringVerified = false;
    if (badge) {
      badge.textContent = "MANIFEST INVALID";
      badge.className = "dsp-tag tag-warn mono";
    }
    return false;
  }

  const requiredAddrs = [d.vault, d.reserve, d.oracle, d.cUSDC, d.cWBNB, d.usdcMock, d.wbnbMock];
  if (!requiredAddrs.every(isNonZeroAddress)) {
    state.wiringVerified = false;
    if (badge) {
      badge.textContent = "INVALID ADDRESS IN MANIFEST";
      badge.className = "dsp-tag tag-warn mono";
    }
    return false;
  }

  try {
    const [vUsdc, vWbnb, vOracle, vReserve, rVault, minBuy, minSell] = await Promise.all([
      state.publicClient.readContract({ address: d.vault, abi: VAULT_ABI, functionName: "cUSDC" }),
      state.publicClient.readContract({ address: d.vault, abi: VAULT_ABI, functionName: "cWBNB" }),
      state.publicClient.readContract({ address: d.vault, abi: VAULT_ABI, functionName: "oracle" }),
      state.publicClient.readContract({ address: d.vault, abi: VAULT_ABI, functionName: "reserve" }),
      state.publicClient.readContract({ address: d.reserve, abi: RESERVE_ABI, functionName: "vault" }),
      state.publicClient.readContract({ address: d.vault, abi: VAULT_ABI, functionName: "minActiveBuyUsdc" }),
      state.publicClient.readContract({ address: d.vault, abi: VAULT_ABI, functionName: "minActiveSellWbnb" }),
    ]);

    const ok =
      vUsdc.toLowerCase() === d.cUSDC.toLowerCase() &&
      vWbnb.toLowerCase() === d.cWBNB.toLowerCase() &&
      vOracle.toLowerCase() === d.oracle.toLowerCase() &&
      vReserve.toLowerCase() === d.reserve.toLowerCase() &&
      rVault.toLowerCase() === d.vault.toLowerCase();

    state.wiringVerified = ok;
    state.minActiveBuyUsdc = BigInt(minBuy);
    state.minActiveSellWbnb = BigInt(minSell);

    if ($("min-notional-spec")) {
      $("min-notional-spec").textContent = `≥ 2 wallets (≥$${fmtE6(state.minActiveBuyUsdc, 0)} cUSDC / ${fmtE6(
        state.minActiveSellWbnb,
        2
      )} cWBNB)`;
    }

    if (badge) {
      badge.textContent = ok ? "ON-CHAIN WIRING VERIFIED · 5/5 SOURCIFY" : "WIRING MISMATCH — WRITES LOCKED";
      badge.className = ok ? "dsp-tag tag-ok mono" : "dsp-tag tag-warn mono";
    }
    syncWalletActionStates();
    return ok;
  } catch {
    state.wiringVerified = false;
    if (badge) {
      badge.textContent = "ON-CHAIN VERIFICATION FAILED";
      badge.className = "dsp-tag tag-warn mono";
    }
    syncWalletActionStates();
    return false;
  }
}

async function refreshChainState() {
  if (!state.deploy) return;
  try {
    const [latestBlock, oracleTry, currId, availUsdc, availWbnb] = await Promise.all([
      state.publicClient.getBlock(),
      state.publicClient.readContract({
        address: state.deploy.oracle,
        abi: ORACLE_ABI,
        functionName: "tryGetPriceE6",
      }),
      state.publicClient.readContract({
        address: state.deploy.vault,
        abi: VAULT_ABI,
        functionName: "currentEpochId",
      }),
      state.publicClient.readContract({
        address: state.deploy.reserve,
        abi: RESERVE_ABI,
        functionName: "availableUsdc",
      }),
      state.publicClient.readContract({
        address: state.deploy.reserve,
        abi: RESERVE_ABI,
        functionName: "availableWbnb",
      }),
    ]);

    state.lastSyncedBlock = latestBlock.number;
    state.chainClockOffset = Number(latestBlock.timestamp) - Math.floor(Date.now() / 1000);
    state.isChainlinkLive = Boolean(oracleTry[0]);
    state.priceE6 = BigInt(oracleTry[1]);
    state.oracleUpdatedAt = Number(oracleTry[2]);
    state.currentEpochId = Number(currId);

    const currSummary = await state.publicClient.readContract({
      address: state.deploy.vault,
      abi: VAULT_ABI,
      functionName: "getEpochSummary",
      args: [currId],
    });
    state.currentEpochClosesAt = Number(currSummary[2]);

    const ageMin = state.oracleUpdatedAt > 0 ? Math.max(0, Math.round((chainNowSec() - state.oracleUpdatedAt) / 60)) : null;

    $("top-price").textContent = state.isChainlinkLive ? `$${fmtE6(state.priceE6, 2)}` : "STALE";
    $("top-epoch").textContent = `#${state.currentEpochId}`;
    $("top-reserve").textContent = `${fmtE6(availUsdc, 0)} cUSDC · ${fmtE6(availWbnb, 1)} cWBNB`;
    if ($("top-sync-chip")) {
      $("top-sync-chip").textContent = `CHAIN 97 · BLK #${state.lastSyncedBlock.toString()}${ageMin !== null ? ` · FEED ${ageMin}m` : ""}`;
    }
    if ($("oracle-source")) {
      $("oracle-source").textContent = state.isChainlinkLive
        ? `Live Chainlink (${ageMin ?? 0}m old) at closeEpoch`
        : "Chainlink STALE (>1h) — settlement paused";
    }
    if ($("analyzer-epoch-tag")) $("analyzer-epoch-tag").textContent = `EPOCH #${state.currentEpochId}`;
    if ($("col3-epoch-title")) $("col3-epoch-title").textContent = `EPOCH #${state.currentEpochId} & TWAP SCHEDULES`;
    const curBtn = $("btn-load-current");
    if (curBtn) curBtn.textContent = `CURRENT #${state.currentEpochId}`;

    updateComposerUI();
    updateCountdown();
  } catch (err) {
    state.isChainlinkLive = false;
    if ($("top-price")) $("top-price").textContent = "RPC STALE";
    if ($("oracle-source")) $("oracle-source").textContent = "RPC sync failed";
    console.warn("Chain refresh warning:", err);
  }
}

function updateCountdown() {
  const el = $("top-timer");
  if (!el || !state.currentEpochClosesAt) return;
  const rem = state.currentEpochClosesAt - chainNowSec();
  el.textContent = rem > 0 ? `${rem}s` : "ELAPSED";
  updateComposerUI();
  updateEpochActionButtons();
}

function renderProofsAndContracts() {
  const proofEl = $("live-proof-container");
  const contractsEl = $("contracts-table-wrap");
  const hcuEl = $("hcu-table-wrap");
  const scBody = $("sc-table-body");
  const scTag = $("sc-status-tag");
  const scFooter = $("sc-footer-strip");

  if (state.proof && proofEl) {
    const p = state.proof;
    const ep1 = p.epoch1_fullAntiphaseCow;
    const ep2 = p.epoch2_partialCowResidualReserve;
    const ep3 = p.epoch3_sybilDecoyDefenseAbort;

    const subGasDelta =
      Math.max(ep1.submitIntentTelemetry.gasBuy, ep1.submitIntentTelemetry.gasSell, ep1.submitIntentTelemetry.gasDecoy) -
      Math.min(ep1.submitIntentTelemetry.gasBuy, ep1.submitIntentTelemetry.gasSell, ep1.submitIntentTelemetry.gasDecoy);
    const subLogDelta =
      Math.max(ep1.submitIntentTelemetry.logsBuy, ep1.submitIntentTelemetry.logsSell, ep1.submitIntentTelemetry.logsDecoy) -
      Math.min(ep1.submitIntentTelemetry.logsBuy, ep1.submitIntentTelemetry.logsSell, ep1.submitIntentTelemetry.logsDecoy);
    const claimGasDelta =
      Math.max(ep1.claimTelemetry.gasBuy, ep1.claimTelemetry.gasSell, ep1.claimTelemetry.gasDecoy) -
      Math.min(ep1.claimTelemetry.gasBuy, ep1.claimTelemetry.gasSell, ep1.claimTelemetry.gasDecoy);
    const claimLogDelta =
      Math.max(ep1.claimTelemetry.logsBuy, ep1.claimTelemetry.logsSell, ep1.claimTelemetry.logsDecoy) -
      Math.min(ep1.claimTelemetry.logsBuy, ep1.claimTelemetry.logsSell, ep1.claimTelemetry.logsDecoy);

    const allZeroParity = subLogDelta === 0 && claimGasDelta === 0 && claimLogDelta === 0;

    if (scTag) {
      scTag.textContent = allZeroParity ? "RECORDED · Δ 0 CLAIM PARITY" : "VARIANCE DETECTED";
      scTag.className = allZeroParity ? "dsp-tag tag-ok mono" : "dsp-tag tag-warn mono";
    }
    if (scFooter) {
      scFooter.textContent = "";
      scFooter.append(
        Object.assign(document.createElement("span"), { className: "live-dot" }),
        document.createTextNode(
          `RECORDED CHAIN 97 ARTIFACT · EPOCH #${ep1.epochId} (${p.executedAt ? p.executedAt.slice(0, 10) : "v2.0"})`
        )
      );
    }

    if (scBody) {
      const claimRow = Array.isArray(state.hcu) ? state.hcu.find((r) => r.fn.startsWith("claim")) : null;
      const depthStr = claimRow ? `${(claimRow.depthHcu / 1e6).toFixed(2)}M` : "N/A";
      const depthPctStr = claimRow ? `${((claimRow.depthHcu / 5_000_000) * 100).toFixed(1)}% · Δ 0` : "Unavailable";

      scBody.innerHTML = `
        <tr>
          <td>submitIntent Logs</td>
          <td>${Number(ep1.submitIntentTelemetry.logsBuy)}</td>
          <td>${Number(ep1.submitIntentTelemetry.logsSell)}</td>
          <td>${Number(ep1.submitIntentTelemetry.logsDecoy)}</td>
          <td class="${subLogDelta === 0 ? "text-sell" : "text-buy"}">Δ ${subLogDelta} LOGS</td>
        </tr>
        <tr>
          <td>submitIntent Gas</td>
          <td>${Number(ep1.submitIntentTelemetry.gasBuy).toLocaleString()}</td>
          <td>${Number(ep1.submitIntentTelemetry.gasSell).toLocaleString()}</td>
          <td>${Number(ep1.submitIntentTelemetry.gasDecoy).toLocaleString()}</td>
          <td class="${subGasDelta <= 128 ? "text-sell" : "text-buy"}">Δ ${subGasDelta} GAS</td>
        </tr>
        <tr>
          <td>claim() GasUsed</td>
          <td>${Number(ep1.claimTelemetry.gasBuy).toLocaleString()}</td>
          <td>${Number(ep1.claimTelemetry.gasSell).toLocaleString()}</td>
          <td>${Number(ep1.claimTelemetry.gasDecoy).toLocaleString()}</td>
          <td class="${claimGasDelta === 0 ? "text-sell" : "text-buy"}">Δ ${claimGasDelta} GAS</td>
        </tr>
        <tr>
          <td>claim() Logs</td>
          <td>${Number(ep1.claimTelemetry.logsBuy)}</td>
          <td>${Number(ep1.claimTelemetry.logsSell)}</td>
          <td>${Number(ep1.claimTelemetry.logsDecoy)}</td>
          <td class="${claimLogDelta === 0 ? "text-sell" : "text-buy"}">Δ ${claimLogDelta} LOGS</td>
        </tr>
        <tr>
          <td>Foundry Depth (5M Cap)</td>
          <td>${escHtml(depthStr)}</td>
          <td>${escHtml(depthStr)}</td>
          <td>${escHtml(depthStr)}</td>
          <td class="${claimRow ? "text-sell" : "text-dim"}">${escHtml(depthPctStr)}</td>
        </tr>
      `;
    }

    const ep3Tuple = `(${Boolean(ep3.kmsDecryption.quorumMet)}, ${Number(ep3.kmsDecryption.netWbnbFromReserve)}, ${Number(
      ep3.kmsDecryption.netUsdcFromReserve
    )})`;
    const ep3RefundVerified = ep3.refundVerification?.refundExactMatch === true;

    proofEl.innerHTML = `
      <div class="proof-cards">
        <div class="proof-card">
          <h3>Epoch #${Number(ep1.epochId)}: 100% Antiphase CoW Match</h3>
          <div class="meta-list">
            <div><span class="badge ${ep1.kmsDecryption.reserveEpochsDelta === 0 ? "badge-ok" : "badge-warn"}">${Number(
      ep1.kmsDecryption.reserveEpochsDelta
    )} Reserve Touch</span> &middot; KMS ${(Number(ep1.kmsDecryption.latencyMs) / 1000).toFixed(1)}s</div>
            <div>Net Decrypted: <span class="mono">(${Boolean(ep1.kmsDecryption.quorumMet)}, ${Number(
      ep1.kmsDecryption.netWbnbFromReserve
    )}, ${Number(ep1.kmsDecryption.netUsdcFromReserve)})</span></div>
            <div>submitIntent: ${txLinkHtml(ep1.txs.submitBuy, "BUY")} &middot; ${txLinkHtml(
      ep1.txs.submitSell,
      "SELL"
    )} &middot; ${txLinkHtml(ep1.txs.submitDecoy, "DECOY")}</div>
            <div>Finalize: ${txLinkHtml(ep1.txs.finalizeEpoch)} &middot; Audit ACL: ${txLinkHtml(ep1.txs.grantAuditAccess)}</div>
            <div>Unauthorized Auditor Refused: <strong class="${
              ep1.userAndAuditVerification.unauthorizedAuditorRefused ? "text-sell" : "text-danger"
            }">${ep1.userAndAuditVerification.unauthorizedAuditorRefused ? "VERIFIED LIVE" : "UNVERIFIED"}</strong></div>
          </div>
        </div>
        <div class="proof-card">
          <h3>Epoch #${Number(ep2.epochId)}: Partial CoW + Reserve</h3>
          <div class="meta-list">
            <div><span class="badge badge-warn">Residual Only</span> &middot; KMS ${(
              Number(ep2.kmsDecryption.latencyMs) / 1000
            ).toFixed(1)}s</div>
            <div>Net cWBNB Filled by Reserve: <span class="mono">${fmtE6(
              BigInt(ep2.kmsDecryption.netWbnbFromReserve),
              6
            )} cWBNB</span></div>
            <div>Close: ${txLinkHtml(ep2.txs.closeEpoch)} &middot; Finalize: ${txLinkHtml(ep2.txs.finalizeEpoch)}</div>
            <div>Claims: ${txLinkHtml(ep2.txs.claimBuy, "Alice")} &middot; ${txLinkHtml(ep2.txs.claimSell, "Bob")}</div>
          </div>
        </div>
        <div class="proof-card">
          <h3>Epoch #${Number(ep3.epochId)}: Dust &amp; Decoy Sybil Blocked</h3>
          <div class="meta-list">
            <div><span class="badge ${ep3.kmsDecryption.quorumMet ? "badge-warn" : "badge-abort"}">${
      ep3.kmsDecryption.quorumMet ? "Quorum Met" : "Masked Abort"
    }</span> &middot; KMS ${(Number(ep3.kmsDecryption.latencyMs) / 1000).toFixed(1)}s</div>
            <div>Decrypted Tuple &rarr; <span class="mono">${escHtml(ep3Tuple)}</span></div>
            <div>Close: ${txLinkHtml(ep3.txs.closeEpoch)} &middot; Finalize: ${txLinkHtml(ep3.txs.finalizeEpoch)}</div>
            <div>Refund Claim: ${txLinkHtml(ep3.txs.claimRefund, "Alice Refund")} (${
      ep3RefundVerified ? "balance verified live" : "receipt recorded"
    })</div>
          </div>
        </div>
      </div>

      <div class="table-wrap">
        <table>
          <thead>
            <tr><th>Recorded Chain 97 Call (Ep #${Number(ep1.epochId)})</th><th>BUY</th><th>SELL</th><th>DECOY (0,0)</th><th>Measured Delta</th></tr>
          </thead>
          <tbody>
            <tr>
              <td class="mono">submitIntent gasUsed</td>
              <td class="mono">${Number(ep1.submitIntentTelemetry.gasBuy).toLocaleString()}</td>
              <td class="mono">${Number(ep1.submitIntentTelemetry.gasSell).toLocaleString()}</td>
              <td class="mono">${Number(ep1.submitIntentTelemetry.gasDecoy).toLocaleString()}</td>
              <td><span class="badge ${subGasDelta <= 128 ? "badge-ok" : "badge-warn"}">Δ ${subGasDelta} gas</span></td>
            </tr>
            <tr>
              <td class="mono">submitIntent logs</td>
              <td class="mono">${Number(ep1.submitIntentTelemetry.logsBuy)}</td>
              <td class="mono">${Number(ep1.submitIntentTelemetry.logsSell)}</td>
              <td class="mono">${Number(ep1.submitIntentTelemetry.logsDecoy)}</td>
              <td><span class="badge ${subLogDelta === 0 ? "badge-ok" : "badge-warn"}">Δ ${subLogDelta} logs</span></td>
            </tr>
            <tr>
              <td class="mono">claim gasUsed</td>
              <td class="mono">${Number(ep1.claimTelemetry.gasBuy).toLocaleString()}</td>
              <td class="mono">${Number(ep1.claimTelemetry.gasSell).toLocaleString()}</td>
              <td class="mono">${Number(ep1.claimTelemetry.gasDecoy).toLocaleString()}</td>
              <td><span class="badge ${claimGasDelta === 0 ? "badge-ok" : "badge-warn"}">Δ ${claimGasDelta} gas</span></td>
            </tr>
            <tr>
              <td class="mono">claim logs</td>
              <td class="mono">${Number(ep1.claimTelemetry.logsBuy)}</td>
              <td class="mono">${Number(ep1.claimTelemetry.logsSell)}</td>
              <td class="mono">${Number(ep1.claimTelemetry.logsDecoy)}</td>
              <td><span class="badge ${claimLogDelta === 0 ? "badge-ok" : "badge-warn"}">Δ ${claimLogDelta} logs</span></td>
            </tr>
          </tbody>
        </table>
      </div>
    `;
  } else {
    if (scTag) {
      scTag.textContent = "ARTIFACT UNAVAILABLE";
      scTag.className = "dsp-tag tag-warn mono";
    }
    if (scBody) {
      scBody.innerHTML = `<tr><td colspan="5" class="muted">Proof artifact unavailable.</td></tr>`;
    }
    if (proofEl) {
      proofEl.innerHTML = `<p class="muted mono">Proof artifact unavailable.</p>`;
    }
  }

  if (Array.isArray(state.hcu) && hcuEl) {
    hcuEl.innerHTML = `
      <table>
        <thead>
          <tr><th>Function</th><th>Tx HCU (Cap: 20,000,000)</th><th>Depth HCU (Cap: 5,000,000)</th><th>Parity / Property</th></tr>
        </thead>
        <tbody>
          ${state.hcu
            .map((r) => {
              const txNum = Number(r.txHcu) || 0;
              const depthNum = Number(r.depthHcu) || 0;
              const txPct = Math.min(100, (txNum / 20_000_000) * 100);
              const depthPct = Math.min(100, (depthNum / 5_000_000) * 100);
              return `
                <tr>
                  <td class="mono">${escHtml(r.fn)}</td>
                  <td>
                    <div class="meter-wrap">
                      <span class="mono">${txNum.toLocaleString()} (${txPct.toFixed(1)}%)</span>
                      <div class="meter-track"><div class="meter-fill" style="width:${Math.max(txPct, txNum > 0 ? 3 : 0)}%"></div></div>
                    </div>
                  </td>
                  <td>
                    <div class="meter-wrap">
                      <span class="mono">${depthNum.toLocaleString()} (${depthPct.toFixed(1)}%)</span>
                      <div class="meter-track"><div class="meter-fill ${depthPct > 35 ? "gold" : ""}" style="width:${Math.max(depthPct, depthNum > 0 ? 3 : 0)}%"></div></div>
                    </div>
                  </td>
                  <td><span class="badge badge-ok">${escHtml(r.variance)}</span></td>
                </tr>
              `;
            })
            .join("")}
        </tbody>
      </table>
    `;
  } else if (hcuEl) {
    hcuEl.innerHTML = `<p class="muted mono">HCU telemetry artifact unavailable.</p>`;
  }

  if (state.deploy && contractsEl) {
    const d = state.deploy;
    const rows = [
      ["AntiphaseVault (v2.0)", d.vault, "Core FHE CoW Batch TWAP/DCA Vault (immutable oracle & reserve, $10 quorum floor)", true],
      ["AntiphaseReserve (v2.0)", d.reserve, "Bind-Once Residual Backstop Reserve (24h withdraw timelock, Decrypting guard)", true],
      ["AntiphasePriceOracle (v2.0)", d.oracle, "Ownerless Immutable Chainlink BNB/USD Normalizer (<=1h freshness, zero fallback)", true],
      ["ConfidentialWBNB (cWBNB)", d.cWBNB, "Canonical OpenZeppelin ERC7984ERC20Wrapper (6 dec, rate 1e12)", true],
      ["WBNBMock (v2.0)", d.wbnbMock, "Faucet-Only Testnet Wrapped BNB (18 dec, capped 100 WBNB/call)", true],
      ["Zama cUSDCMock (Official)", d.cUSDC, "Official Zama BSC Testnet ERC-7984 USDC Wrapper", false],
      ["Chainlink BNB/USD (Official)", d.chainlinkBnbUsd, "Live Chainlink AggregatorV3 Feed (8 decimals)", false],
    ];
    contractsEl.innerHTML = `
      <table>
        <thead>
          <tr><th>Contract</th><th>BSC Testnet Address</th><th>Role</th><th>Verification</th></tr>
        </thead>
        <tbody>
          ${rows
            .map(
              ([name, addr, role, sourcify]) => `
            <tr>
              <td><strong>${escHtml(name)}</strong></td>
              <td class="mono">${addrLinkHtml(addr, addr)}</td>
              <td class="muted">${escHtml(role)}</td>
              <td>${
                sourcify && isNonZeroAddress(addr)
                  ? `<a href="${SOURCIFY_REPO_BASE}/${addr}/" target="_blank" rel="noopener noreferrer" class="badge badge-ok">Sourcify Exact Match</a>`
                  : `<span class="badge badge-warn">Canonical Protocol</span>`
              }</td>
            </tr>
          `
            )
            .join("")}
        </tbody>
      </table>
    `;
  }
}

function wireEvents() {
  document.querySelectorAll("[data-lens]").forEach((btn) => {
    btn.addEventListener("click", () => updateSideChannelLens(btn.dataset.lens));
  });

  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => switchTab(tab.dataset.tab));
  });

  document.querySelectorAll("[data-bnb-eq]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (state.busy) return;
      const bnbE6 = parseUnits6(btn.dataset.bnbEq);
      if (state.side === "buy" && state.priceE6 > 0n) {
        const usdE6 = (bnbE6 * state.priceE6) / 1_000_000n;
        $("input-amount").value = fmtE6(usdE6, 2).replaceAll(",", "");
      } else if (state.side === "sell") {
        $("input-amount").value = fmtE6(bnbE6, 2).replaceAll(",", "");
      }
      updateComposerUI();
    });
  });

  document.querySelectorAll("[data-jump-ep]").forEach((btn) => {
    btn.addEventListener("click", () => loadInspectedEpoch(Number(btn.dataset.jumpEp)));
  });

  document.querySelectorAll("[data-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (state.busy) return;
      state.mode = btn.dataset.mode;
      document.querySelectorAll("[data-mode]").forEach((b) => b.classList.toggle("active", b === btn));
      updateComposerUI();
    });
  });

  document.querySelectorAll("[data-side]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (state.busy) return;
      state.side = btn.dataset.side;
      document.querySelectorAll("[data-side]").forEach((b) => b.classList.toggle("active", b === btn));
      if (state.side === "buy" && state.priceE6 > 0n) {
        $("input-amount").value = fmtE6(state.priceE6, 2).replaceAll(",", "");
      }
      if (state.side === "sell") $("input-amount").value = "1.00";
      updateComposerUI();
    });
  });

  $("input-amount")?.addEventListener("input", updateComposerUI);
  $("input-slices")?.addEventListener("input", updateComposerUI);

  // Clear decrypted receipt immediately when selection inputs change (closes Web M2)
  $("receipt-epoch-id")?.addEventListener("input", () => clearReceiptOutput());
  $("receipt-trader-addr")?.addEventListener("input", () => clearReceiptOutput());

  // Schedule ID Lookup (closes Web L4)
  $("btn-lookup-sched")?.addEventListener("click", async () => {
    const raw = ($("lookup-sched-id")?.value || "").trim();
    if (!/^[1-9]\d*$/.test(raw)) {
      setBanner("Enter a positive integer Schedule ID to look up.", "err");
      return;
    }
    state.lookupScheduleId = Number(raw);
    $("btn-reset-sched")?.classList.remove("hidden");
    await loadSchedules();
  });
  $("btn-reset-sched")?.addEventListener("click", async () => {
    state.lookupScheduleId = null;
    if ($("lookup-sched-id")) $("lookup-sched-id").value = "";
    $("btn-reset-sched")?.classList.add("hidden");
    await loadSchedules();
  });

  $("btn-connect")?.addEventListener("click", connectWallet);
  $("btn-faucet-usdc")?.addEventListener("click", handleFaucetUsdc);
  $("btn-faucet-wbnb")?.addEventListener("click", handleFaucetWbnb);
  $("btn-approve-ops")?.addEventListener("click", handleApproveOperators);
  $("btn-revoke-ops")?.addEventListener("click", handleRevokeOperators);
  $("btn-submit-intent")?.addEventListener("click", handleSubmitIntent);
  $("btn-close-epoch")?.addEventListener("click", () => handleCloseEpoch());
  $("btn-finalize-epoch")?.addEventListener("click", handleFinalizeEpoch);
  $("btn-claim-epoch")?.addEventListener("click", handleClaimEpoch);
  $("btn-abort-epoch")?.addEventListener("click", handleAbortEpoch);
  $("btn-load-epoch")?.addEventListener("click", () => loadInspectedEpoch($("inspect-epoch-id").value));
  $("btn-load-current")?.addEventListener("click", () => loadInspectedEpoch(state.currentEpochId));
  $("btn-refresh-chain")?.addEventListener("click", async () => {
    await refreshChainState();
    await loadInspectedEpoch(state.inspectedEpochId);
    await loadSchedules();
    await refreshWalletReadiness();
  });
  $("btn-load-handles")?.addEventListener("click", handleLoadReceiptHandles);
  $("btn-user-decrypt")?.addEventListener("click", handleUserDecrypt);
  $("btn-grant-audit")?.addEventListener("click", handleGrantAudit);

  if (window.ethereum) {
    window.ethereum.on("accountsChanged", async (accs) => {
      bindWalletAccount(accs?.[0] || null);
      await refreshWalletReadiness();
      await loadSchedules();
    });
    window.ethereum.on("chainChanged", async () => {
      state.zamaSdk = null;
      clearReceiptOutput();
      await readWalletChainId();
      await refreshWalletReadiness();
    });
  }
}

async function safeFetchJson(url) {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function bootstrap() {
  initOscilloscope();
  wireEvents();

  // Load each artifact independently so a missing telemetry file never disables the desk (closes Web L6)
  const [depRes, proofRes, hcuRes] = await Promise.all([
    safeFetchJson("/data/bsc-testnet.json"),
    safeFetchJson("/data/bsc-testnet-e2e-proof.json"),
    safeFetchJson("/data/hcu-telemetry.json"),
  ]);
  state.deploy = depRes;
  state.proof = proofRes;
  state.hcu = hcuRes;

  updateSideChannelLens("buy");
  renderProofsAndContracts();

  if (state.deploy) {
    await verifyOnChainWiring();
    await refreshChainState();
    if (state.currentEpochId > 0) {
      await loadInspectedEpoch(state.currentEpochId);
    }
    await loadSchedules();
    setInterval(updateCountdown, 1000);
    setInterval(refreshChainState, 15_000);
  }

  if (window.ethereum) {
    try {
      await readWalletChainId();
      const accs = await window.ethereum.request({ method: "eth_accounts" });
      if (accs?.[0]) {
        bindWalletAccount(accs[0]);
        await refreshWalletReadiness();
        await loadSchedules();
      }
    } catch {
      // Ignore silent account restore errors
    }
  }
}

bootstrap();
