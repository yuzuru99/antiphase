import {
  createPublicClient,
  createWalletClient,
  custom,
  fallback,
  http,
  parseEther,
} from "viem";
import { bscTestnet as viemBscTestnet } from "viem/chains";
import {
  BSC_TESTNET_CHAIN_ID,
  BSC_TESTNET_HEX,
  BSC_TESTNET_RPC,
  BSC_TESTNET_BACKUP_RPCS,
  ERROR_ABI,
  BSCSCAN_BASE,
  SOURCIFY_REPO_BASE,
  PINNED_RELEASE,
  MAX_UINT64,
  ZERO_ADDRESS,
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
const MAX_CLOSE_GRACE_SEC = 600;

const eqAddr = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();

const ALL_RPCS = [BSC_TESTNET_RPC, ...BSC_TESTNET_BACKUP_RPCS];

function makePublicClient(urls) {
  return createPublicClient({
    chain: viemBscTestnet,
    batch: { multicall: { wait: 16 } },
    pollingInterval: 1_000, // blocks take under a second; the 4s default wastes part of the 90s window
    transport: fallback(
      urls.map((url) => http(url, { batch: { wait: 16 }, timeout: 3_500, retryCount: 0 })),
      { retryCount: 1, retryDelay: 200 }
    ),
  });
}

const state = {
  deploy: null,
  wiringVerified: false,
  wiringVerifiedBlock: 0n,
  vaultOwner: null,
  reserveOwner: null,
  proof: null,
  hcu: null,
  rpcUrl: BSC_TESTNET_RPC,
  publicClient: makePublicClient(ALL_RPCS),
  walletClient: null,
  account: null,
  accountGen: 0,
  walletChainId: null,
  zamaSdk: null,
  priceE6: 0n,
  oracleUpdatedAt: 0,
  // Explicitly separate "unknown" | "live" | "stale" | "rpc_error" (closes Web L-01)
  oracleStatus: "unknown",
  lastSyncedBlock: 0n,
  chainClockOffset: 0,
  currentEpochId: 0,
  currentEpochClosesAt: 0,
  currentEpochMinQuorum: 2,
  minActiveBuyUsdc: 10_000_000n,
  minActiveSellWbnb: 20_000n,
  inspectedEpochId: 1,
  inspectedEpoch: null,
  inspectedLoading: false,
  inspectedPosition: null,
  lookupScheduleId: null,
  schedSeq: 0,
  schedKey: null,
  schedFailed: false,
  mode: "single",
  modePicked: false,
  side: "buy",
  lastSide: null,
  amountTouched: false,
  amountPct: null,
  walletAsk: null, // the open wallet prompt: { text, since, stop }
  sentIn: new Map(), // epochId -> { count, real }: what this session sent, to tell own orders from other wallets'
  oldOrderIds: [],
  oldScanned: false,
  guide: null,
  guideSeq: 0,
  guidePending: false,
  guideRetries: 0,
  minBlock: 0n,
  bal: null,
  balSeq: 0,
  balHidden: false,
  balUpdating: false,
  busy: false,
  connecting: false,
  epochLoadSeq: 0,
  receiptSeq: 0,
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

// The Zama gateway can lag behind BSC for fresh ciphertexts: that is a retry, not an ACL refusal
function isZamaNotReady(err) {
  for (let e = err; e; e = e.cause) {
    if (/readiness_check_timed_out|not ready for decryption/i.test(`${e.shortMessage || ""} ${e.message || ""}`)) return true;
  }
  return false;
}

const REVERT_TEXT = {
  AlreadyClaimed: "You already collected this epoch.",
  DecryptTimeoutNotReached: "This epoch can only be cancelled one hour after it was closed.",
  EpochNotDecrypting: "This epoch is no longer waiting for decryption. Someone may have settled it already.",
  EpochNotOpen: "This epoch is already closed. Someone may have closed it just before you.",
  EpochNotSettled: "This epoch is not settled yet.",
  EpochStillOpen: "This epoch is still open. Wait for the timer to end.",
  EpochSubmissionWindowClosed: "The epoch ended before your order could be sent. Open a new epoch and submit again.",
  InsufficientReserveUsdc: "The reserve does not hold enough cUSDC to settle this epoch.",
  InsufficientReserveWbnb: "The reserve does not hold enough cWBNB to settle this epoch.",
  InvalidEpoch: "That epoch does not exist.",
  InvalidOraclePrice: "The BNB price feed is not usable right now.",
  NoPositionInEpoch: "This wallet has no order in that epoch.",
  NotScheduleOwner: "Only the owner of this schedule can do that.",
  OracleNotLive: "The BNB price feed is too old right now, so this cannot settle.",
  OracleIsLive: "The BNB price feed is live again, so the epoch can be closed normally.",
  ScheduleNotActive: "This schedule is finished or cancelled.",
  SliceNotDueYet: "This schedule already ran in this epoch. Its next slice is for a later epoch.",
  StaleOraclePrice: "The BNB price feed is too old right now, so this cannot settle.",
};

function errChain(err) {
  const list = [];
  for (let e = err; e && list.length < 12; e = e.cause) list.push(e);
  return list;
}

/** One place that turns wallet, RPC, contract and Zama errors into a sentence with a next step. */
function errText(prefix, err) {
  const chain = errChain(err);
  const text = chain.map((e) => `${e.shortMessage || ""} ${e.message || ""} ${e.details || ""}`).join(" ");
  if (chain.some((e) => e.code === "STOPPED")) {
    return "Stopped waiting. If the request is still open in your wallet, reject it there. If you approve it later, this page picks it up.";
  }
  if (chain.some((e) => e.code === 4001) || /user (rejected|denied|declined)/i.test(text)) {
    return "You declined the request in your wallet, so nothing was sent. Click again when you are ready.";
  }
  if (chain.some((e) => e.code === -32002) || /already pending/i.test(text)) {
    return "Your wallet already has a request waiting. Open the wallet and answer that one first.";
  }
  if (/insufficient funds|exceeds the balance of the account/i.test(text)) {
    return "Your wallet does not have enough tBNB to pay for gas.";
  }
  if (isZamaNotReady(err)) {
    return "Zama gateway has not synced this ciphertext yet (testnet delay, not a refusal). Wait about a minute, then click again.";
  }
  // Our own checks already read as a full sentence
  if (err?.name === "Error" && !err.shortMessage && !err.cause && err.code === undefined) return err.message;
  const revert = chain.find((e) => e.data?.errorName)?.data.errorName;
  if (REVERT_TEXT[revert]) return REVERT_TEXT[revert];
  if (chain.some((e) => e.name === "WaitForTransactionReceiptTimeoutError")) {
    return "The transaction was sent but is not confirmed after 3 minutes. Check it on BscScan before trying again.";
  }
  return `${prefix}: ${err?.shortMessage || err?.message || "unknown error"}`;
}

/** Shows the error, then re-reads the chain: the usual cause is that someone else acted first. */
function reportError(prefix, err, gen) {
  setBanner(errText(prefix, err), "err", gen);
  refreshChainState().then(() => {
    if (!state.inspectedLoading) loadInspectedEpoch(state.inspectedEpochId, { quiet: true });
  });
}

function clearBanner() {
  const el = $("status-banner");
  if (!el) return;
  el.textContent = "";
  el.className = "status-banner hidden";
}

/**
 * XSS-safe status banner builder: accepts a plain string or an array of
 * string | { tx: hash, label? } | { addr: address, label? } | { mono: text } segments.
 * Optionally checks `expectedAccountGen` so stale async failures never appear after wallet switches (Web L-02).
 */
function setBanner(content, tone = "info", expectedAccountGen = null) {
  if (expectedAccountGen !== null && expectedAccountGen !== state.accountGen) return;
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
  document
    .querySelectorAll("[data-mode], [data-side], [data-pct], [data-drip-id], [data-cancel-id], [data-decrypt-sched-id]")
    .forEach((b) => {
    b.disabled = Boolean(flag);
  });
  if (flag) updateEpochActionButtons(); // lock them now, not at the next tick
  else {
    syncWalletActionStates();
    updateComposerUI();
    applyDefaultAmount(); // the price may have moved while an action was running
    applyPercent(); // and the balance may have changed
    if (state.account) refreshGuide();
  }
  renderGuide();
}

function clearReceiptOutput(msg = 'Enter an Epoch ID and click "READ CIPHERTEXT HANDLES".') {
  state.receiptSeq += 1;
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
  $("guide")?.classList.toggle("hidden", tabName !== "desk");
}

let zamaSdkModulesPromise = null;

function loadZamaSdkModules() {
  if (!zamaSdkModulesPromise) {
    zamaSdkModulesPromise = Promise.all([
      import("@zama-fhe/sdk"),
      import("@zama-fhe/sdk/viem"),
      import("@zama-fhe/sdk/chains"),
      import("@zama-fhe/sdk/web"),
    ])
      .then(([core, viemMod, chainsMod, webMod]) => ({
        ZamaSDK: core.ZamaSDK,
        memoryStorage: core.memoryStorage,
        createConfig: viemMod.createConfig,
        zamaBscTestnet: chainsMod.bscTestnet,
        zamaWebRelayer: webMod.web,
      }))
      .catch((err) => {
        zamaSdkModulesPromise = null;
        throw err;
      });
  }
  return zamaSdkModulesPromise;
}

async function getZamaSdk() {
  if (!state.walletClient || !state.account) {
    throw new Error("Connect a BSC Testnet wallet first.");
  }
  if (!state.zamaSdk) {
    const reqAcct = state.account;
    const reqGen = state.accountGen;
    const reqWalletClient = state.walletClient;
    const { ZamaSDK, memoryStorage, createConfig, zamaBscTestnet, zamaWebRelayer } = await loadZamaSdkModules();
    if (!state.account || !eqAddr(state.account, reqAcct) || state.accountGen !== reqGen) {
      throw new Error("Active wallet changed while loading FHE SDK; please retry.");
    }
    const cfg = createConfig({
      chains: [zamaBscTestnet],
      publicClient: state.publicClient,
      walletClient: reqWalletClient,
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

/** Resolves to the URL if it answers for BSC Testnet from this device, else rejects. */
async function probeRpc(url, timeoutMs = 4_000) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if ((await res.json())?.result !== BSC_TESTNET_HEX) throw new Error(`${url} is not serving BSC Testnet`);
  return url;
}

/**
 * Some networks block the primary RPC. Every read would then wait for its timeout first, so put an endpoint that
 * answers in front. Backups are only asked when the primary has not answered within 0.7s.
 */
async function pickRpc() {
  const backups = new Promise((r) => setTimeout(r, 700)).then(() => Promise.any(BSC_TESTNET_BACKUP_RPCS.map((u) => probeRpc(u))));
  const best = await Promise.any([probeRpc(BSC_TESTNET_RPC), backups]).catch(() => null);
  if (!best || best === state.rpcUrl) return;
  state.rpcUrl = best;
  state.publicClient = makePublicClient([best, ...ALL_RPCS.filter((u) => u !== best)]);
  state.zamaSdk = null; // rebuilt on next use with the new client
}

const isUnknownChainError = (err) =>
  err?.code === 4902 || err?.data?.originalError?.code === 4902 || /unrecognized chain|wallet_addEthereumChain/i.test(err?.message || "");

/**
 * Wallets such as Brave test the first RPC URL themselves and refuse the network if that single check fails.
 * So offer URLs that already answer on this device, and try the next one when the wallet's own check fails.
 */
async function addBscTestnet() {
  // Official endpoint first, then another provider in case the whole domain is blocked
  const order = [BSC_TESTNET_BACKUP_RPCS[0], BSC_TESTNET_RPC, ...BSC_TESTNET_BACKUP_RPCS.slice(1)];
  const checked = await Promise.allSettled(order.map((u) => probeRpc(u)));
  const alive = order.filter((_, i) => checked[i].status === "fulfilled");
  const urls = [...alive, ...order.filter((u) => !alive.includes(u))].slice(0, 3);
  for (let i = 0; i < urls.length; i++) {
    try {
      await askWallet("Add BSC Testnet to the wallet. Nothing is sent.", () =>
        window.ethereum.request({
          method: "wallet_addEthereumChain",
          params: [
            {
              chainId: BSC_TESTNET_HEX,
              chainName: "BNB Smart Chain Testnet",
              nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 },
              rpcUrls: [...urls.slice(i), ...urls.slice(0, i)],
              blockExplorerUrls: [BSCSCAN_BASE],
            },
          ],
        })
      );
      return;
    } catch (err) {
      // Brave reports a failed RPC check with code 4001 too, in the phone's language, but always names the method
      if (!/eth_chainId/i.test(err?.message || "")) throw err;
    }
  }
  throw new Error(
    `Your wallet could not reach BSC Testnet, so it did not add the network. Add it by hand in the wallet's network settings: ` +
      `chain ID 97, symbol tBNB, RPC ${urls[0]}`
  );
}

async function ensureBscTestnet() {
  if (!window.ethereum) {
    throw new Error("No EVM wallet detected (install MetaMask, Rabby, or OKX Wallet).");
  }
  if ((await readWalletChainId()) === BSC_TESTNET_CHAIN_ID) return;

  try {
    await askWallet("Switch the wallet to BSC Testnet. Nothing is sent.", () =>
      window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: BSC_TESTNET_HEX }] })
    );
  } catch (err) {
    if (!isUnknownChainError(err)) throw err;
    await addBscTestnet();
    // Some wallets add the network without switching to it
    if ((await readWalletChainId()) !== BSC_TESTNET_CHAIN_ID) {
      await askWallet("Switch the wallet to BSC Testnet. Nothing is sent.", () =>
        window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: BSC_TESTNET_HEX }] })
      );
    }
  }

  // Re-verify active wallet chain after switch/add (closes Web L2)
  const finalChain = await readWalletChainId();
  if (finalChain !== BSC_TESTNET_CHAIN_ID) {
    throw new Error(`Wallet is on Chain ID ${finalChain ?? "unknown"}; switch to BSC Testnet (97).`);
  }
}

function canWriteOnChain() {
  return hasVerifiedWallet() && !state.busy;
}

// Wallet connected on BSC Testnet & wiring verified, regardless of an in-flight action: decides whether schedule buttons exist at all
function hasVerifiedWallet() {
  return Boolean(state.account && state.deploy && state.wiringVerified && state.walletChainId === BSC_TESTNET_CHAIN_ID);
}

function canRevokePinned() {
  // Always permit revoking the independently pinned release Vault even if wiring/manifest check failed (Web H-01)
  return Boolean(state.account && state.walletChainId === BSC_TESTNET_CHAIN_ID && !state.busy);
}

function syncWalletActionStates() {
  const ready = canWriteOnChain();
  [
    "btn-faucet-usdc",
    "btn-faucet-wbnb",
    "btn-approve-ops",
    "btn-submit-intent",
    "btn-user-decrypt",
    "btn-grant-audit",
  ].forEach((id) => {
    const el = $(id);
    if (el) el.disabled = !ready;
  });
  const revokeBtn = $("btn-revoke-ops");
  if (revokeBtn) revokeBtn.disabled = !canRevokePinned();
  updateEpochActionButtons();
}

async function connectWallet() {
  if (state.connecting || state.busy) return;
  state.connecting = true;
  try {
    if (!window.ethereum) throw new Error("No wallet found in this browser. Install MetaMask or Rabby, or open this page inside your wallet app.");
    const accounts = await askWallet("Let this site see your address. Nothing is sent.", () =>
      window.ethereum.request({ method: "eth_requestAccounts" })
    );
    const nextAcc = accounts?.[0];
    if (!nextAcc) return;
    // Connect first: a network problem then leaves the guide on SWITCH NETWORK instead of a dead end
    await readWalletChainId();
    bindWalletAccount(nextAcc);
    let networkError = null;
    try {
      await ensureBscTestnet();
    } catch (err) {
      networkError = err;
    }
    await Promise.all([
      refreshWalletReadiness(),
      refreshGuide(),
      loadInspectedEpoch(state.inspectedEpochId, { quiet: true }),
      loadSchedules(),
    ]);
    if (networkError) {
      setBanner(
        `Wallet connected, but it is not on BSC Testnet yet. ${errText("Could not switch network", networkError)}`,
        "err",
        state.accountGen
      );
      return;
    }
    setBanner(["Wallet connected on BSC Testnet (Chain 97): ", { mono: shortHex(nextAcc, 10, 8) }], "ok", state.accountGen);
  } catch (err) {
    setBanner(errText("Wallet connection error", err), "err", state.accountGen);
  } finally {
    state.connecting = false;
    renderGuide();
  }
}

function bindWalletAccount(addr) {
  const normalized = isNonZeroAddress(addr) ? addr : null;
  if (state.account && normalized && eqAddr(state.account, normalized)) return;
  state.accountGen += 1;
  state.account = normalized;
  state.zamaSdk = null;
  resetGuide();
  state.sentIn = loadSent();
  state.walletClient = normalized
    ? createWalletClient({
        account: normalized,
        chain: viemBscTestnet,
        transport: custom(window.ethereum),
      })
    : null;
  if (normalized) {
    // Preload Zama FHE SDK chunk in background only once a wallet is connected
    loadZamaSdkModules().catch(() => {});
  }

  // Immediately clear any previously decrypted plaintext receipts & status banners on identity switch (Web M-01, L-02)
  clearReceiptOutput();
  clearBanner();
  state.inspectedPosition = null;
  if ($("btn-claim-epoch")) $("btn-claim-epoch").textContent = "3. CLAIM / REFUND";
  document.querySelectorAll("[data-sched-dec-slot]").forEach((s) => {
    s.textContent = "";
    s.classList.add("hidden");
  });

  const btn = $("btn-connect");
  if (btn) btn.textContent = normalized ? shortHex(normalized, 6, 4) : "Connect Wallet";

  if (normalized && $("receipt-trader-addr") && !$("receipt-trader-addr").value) {
    $("receipt-trader-addr").value = normalized;
  }
  syncWalletActionStates();
  renderGuide();
}

async function refreshWalletReadiness() {
  const el = $("wallet-readiness-text");
  if (!el) return;
  const reqGen = state.accountGen;
  if (!state.account) {
    el.textContent =
      "Read-only mode active. Connect a BSC Testnet wallet (Chain ID 97) to mint cUSDC/cWBNB, grant a 30-day operator approval to the pinned AntiphaseVault, and execute live transactions.";
    return;
  }
  if (!state.deploy || !state.wiringVerified) {
    el.textContent = `Pinned contract wiring verification pending/failed — write actions locked (REVOKE OP remains active for pinned Vault ${PINNED_RELEASE.vault}).`;
    return;
  }

  try {
    const chainId = await readWalletChainId();
    if (reqGen !== state.accountGen) return;
    if (chainId !== BSC_TESTNET_CHAIN_ID) {
      el.textContent = `Wallet ${shortHex(state.account)} is on Chain ID ${chainId ?? "?"} — switch to BSC Testnet (97) before signing.`;
      return;
    }

    const [opUsdc, opWbnb, hUsdc, hWbnb] = await Promise.all([
      state.publicClient.readContract({
        address: PINNED_RELEASE.cUSDC,
        abi: WRAPPER_ABI,
        functionName: "isOperator",
        args: [state.account, PINNED_RELEASE.vault],
      }),
      state.publicClient.readContract({
        address: PINNED_RELEASE.cWBNB,
        abi: WRAPPER_ABI,
        functionName: "isOperator",
        args: [state.account, PINNED_RELEASE.vault],
      }),
      state.publicClient.readContract({
        address: PINNED_RELEASE.cUSDC,
        abi: WRAPPER_ABI,
        functionName: "confidentialBalanceOf",
        args: [state.account],
      }),
      state.publicClient.readContract({
        address: PINNED_RELEASE.cWBNB,
        abi: WRAPPER_ABI,
        functionName: "confidentialBalanceOf",
        args: [state.account],
      }),
    ]);
    if (reqGen !== state.accountGen) return;

    const usdcInit = !isZeroHandle(hUsdc);
    const wbnbInit = !isZeroHandle(hWbnb);
    el.textContent = "";
    el.append(
      document.createTextNode("Wallet "),
      Object.assign(document.createElement("span"), { className: "mono", textContent: shortHex(state.account) }),
      document.createTextNode(" · cUSDC: "),
      Object.assign(document.createElement("strong"), {
        className: usdcInit ? "text-sell" : "text-buy",
        textContent: `${usdcInit ? "minted" : "not minted yet"}, vault access ${opUsdc ? "on" : "off"}`,
      }),
      document.createTextNode(" · cWBNB: "),
      Object.assign(document.createElement("strong"), {
        className: wbnbInit ? "text-sell" : "text-buy",
        textContent: `${wbnbInit ? "minted" : "not minted yet"}, vault access ${opWbnb ? "on" : "off"}`,
      }),
      document.createTextNode(" · Vault: "),
      Object.assign(document.createElement("span"), { className: "mono", textContent: PINNED_RELEASE.vault })
    );
  } catch (err) {
    if (reqGen !== state.accountGen) return;
    el.textContent = `Connected ${shortHex(state.account)} (RPC sync pending: ${(err?.message || "").slice(0, 60)})`;
  }
}

/**
 * SIDE-INDEPENDENT balance preflight (closes Web H1):
 * Always queries BOTH operator flags and BOTH ERC-7984 balance handles in one uniform batch,
 * and always decrypts ALL initialized token handles together regardless of BUY / SELL / DECOY!
 * Side-specific sufficiency comparison happens strictly inside local browser memory afterwards,
 * and errors omit raw decrypted balances so nothing sensitive lingers in DOM (closes Web L-02).
 */
async function checkOperatorsAndUniformBalances(snap) {
  const [opUsdc, opWbnb, hUsdc, hWbnb] = await Promise.all([
    state.publicClient.readContract({
      address: PINNED_RELEASE.cUSDC,
      abi: WRAPPER_ABI,
      functionName: "isOperator",
      args: [snap.account, PINNED_RELEASE.vault],
    }),
    state.publicClient.readContract({
      address: PINNED_RELEASE.cWBNB,
      abi: WRAPPER_ABI,
      functionName: "isOperator",
      args: [snap.account, PINNED_RELEASE.vault],
    }),
    state.publicClient.readContract({
      address: PINNED_RELEASE.cUSDC,
      abi: WRAPPER_ABI,
      functionName: "confidentialBalanceOf",
      args: [snap.account],
    }),
    state.publicClient.readContract({
      address: PINNED_RELEASE.cWBNB,
      abi: WRAPPER_ABI,
      functionName: "confidentialBalanceOf",
      args: [snap.account],
    }),
  ]);

  if (!opUsdc || !opWbnb) {
    throw new Error("Please click '3. APPROVE 30D OP' first so pinned AntiphaseVault can escrow cUSDC & cWBNB.");
  }

  let balUsdc;
  let balWbnb;
  if (state.bal && state.bal.hUsdc === hUsdc && state.bal.hWbnb === hWbnb) {
    // Same ciphertexts as the balance on screen: nothing to decrypt again, whichever side is traded
    balUsdc = state.bal.usdc;
    balWbnb = state.bal.wbnb;
  } else {
    setBanner("Running side-independent balance preflight (both tokens decrypted uniformly; no gas)…", "info", snap.accountGen);
    [balUsdc, balWbnb] = await decryptBalances(hUsdc, hWbnb);
    // The signature is given, so show the balance too instead of asking again later
    if (snap.accountGen === state.accountGen) state.bal = { usdc: balUsdc, wbnb: balWbnb, hUsdc, hWbnb };
  }
  if (snap.pct !== null) snap.resolvePercent(balUsdc, balWbnb);

  // Local-only comparison after uniform network traffic completes (omit decrypted balances from persistent banner)
  if (snap.totalBuyNeed > 0n && balUsdc < snap.totalBuyNeed) {
    throw new Error('Insufficient cUSDC balance for this order. Lower the amount or click "1. MINT 2,000 cUSDC".');
  }
  if (snap.totalSellNeed > 0n && balWbnb < snap.totalSellNeed) {
    throw new Error('Insufficient cWBNB balance for this order. Lower the amount or click "2. MINT 5 cWBNB".');
  }
}

/**
 * Every wallet prompt goes through here: the guide says what it is for, and the user can stop waiting for a wallet that
 * never answers (common on phones), instead of leaving the page locked.
 */
async function askWallet(text, request) {
  let stopped = false;
  let stop;
  const stopPromise = new Promise((_, reject) => {
    stop = () => {
      stopped = true;
      reject(Object.assign(new Error("Stopped waiting for the wallet"), { code: "STOPPED" }));
    };
  });
  const answer = Promise.resolve().then(request);
  answer.then(
    () => {
      if (!stopped) return;
      setBanner("Your wallet approved the earlier request after all. Updating…", "info");
      setTimeout(() => refreshChainState().then(() => refreshGuide()), 3_000);
    },
    () => {}
  );
  const ask = { text, since: Date.now(), stop };
  state.walletAsk = ask;
  renderGuide();
  try {
    return await Promise.race([answer, stopPromise]);
  } finally {
    if (state.walletAsk === ask) state.walletAsk = null;
    renderGuide();
  }
}

/** Runs the call without sending it. A transaction that would fail is explained here and never reaches the wallet. */
async function simulateFirst(params) {
  for (let i = 0; ; i++) {
    try {
      await state.publicClient.simulateContract({ ...params, abi: [...params.abi, ...ERROR_ABI], account: state.account });
      return;
    } catch (err) {
      // An RPC problem says nothing about the transaction: let the wallet decide
      if (!errChain(err).some((e) => e.name === "ContractFunctionRevertedError")) return;
      if (i >= 3) throw err; // retried because a node can lag behind the previous step
      await new Promise((r) => setTimeout(r, 900));
    }
  }
}

/** One free signature per visit covers the balance, receipts and schedule escrow. */
async function ensurePermit(sdk) {
  const scope = [PINNED_RELEASE.cUSDC, PINNED_RELEASE.cWBNB, PINNED_RELEASE.vault];
  if (await sdk.permits.hasPermit(scope)) return;
  setBanner("Sign in your wallet to read your encrypted data. This is free and sends no transaction.", "info");
  await askWallet("Free signature to read your own encrypted data. Not a transaction: no gas, nothing moves.", () =>
    sdk.permits.grantPermit(scope)
  );
}

async function sendTx(label, writeParams, expectedAccount = null, expectedGen = null) {
  await ensureBscTestnet();
  if (expectedAccount && (!state.account || !eqAddr(state.account, expectedAccount))) {
    throw new Error("Active wallet changed during preparation; action aborted for safety.");
  }
  await simulateFirst(writeParams);
  setBanner(`Confirm this transaction in your wallet: ${label}.`, "info", expectedGen);
  const hash = await askWallet(`Transaction: ${label}.`, () => state.walletClient.writeContract(writeParams));
  setBanner(["Sent: ", `${label} (`, { tx: hash }, "). Waiting for BSC Testnet to confirm…"], "info", expectedGen);
  const receipt = await state.publicClient.waitForTransactionReceipt({ hash, confirmations: 1 });
  if (receipt.status !== "success") {
    throw new Error(
      `The transaction failed on-chain (${shortHex(hash, 10, 8)}), most likely because someone else did the same step just before you. Only gas was spent.`
    );
  }
  // Until a node at this block answers, the guide must not suggest a step based on older state
  if (receipt.blockNumber > state.minBlock) state.minBlock = receipt.blockNumber;
  state.guidePending = true;
  return receipt;
}

async function handleFaucetUsdc() {
  if (!canWriteOnChain()) return;
  const acct = state.account;
  const acctGen = state.accountGen;
  setBusy(true);
  try {
    const amt = 2_000_000_000n;
    await sendTx(
      "step 1 of 3, mint 2,000 USDCMock",
      { address: PINNED_RELEASE.usdcMock, abi: ERC20_ABI, functionName: "mint", args: [acct, amt] },
      acct,
      acctGen
    );
    const currentAllow = await state.publicClient.readContract({
      address: PINNED_RELEASE.usdcMock,
      abi: ERC20_ABI,
      functionName: "allowance",
      args: [acct, PINNED_RELEASE.cUSDC],
    });
    if (currentAllow !== amt) {
      // Exact amount-limited approval (also tightens any pre-existing large allowance — Web H-01)
      await sendTx(
        "step 2 of 3, allow the cUSDC wrapper to take 2,000 USDCMock",
        { address: PINNED_RELEASE.usdcMock, abi: ERC20_ABI, functionName: "approve", args: [PINNED_RELEASE.cUSDC, amt] },
        acct,
        acctGen
      );
    }
    const rec = await sendTx(
      "step 3 of 3, wrap 2,000 USDCMock into cUSDC",
      { address: PINNED_RELEASE.cUSDC, abi: WRAPPER_ABI, functionName: "wrap", args: [acct, amt] },
      acct,
      acctGen
    );
    setBanner(["Minted & wrapped 2,000 cUSDC into your encrypted ERC-7984 balance (", { tx: rec.transactionHash }, ")."], "ok", acctGen);
    await refreshWalletReadiness();
  } catch (err) {
    reportError("cUSDC Faucet failed", err, acctGen);
  } finally {
    setBusy(false);
  }
}

async function handleFaucetWbnb() {
  if (!canWriteOnChain()) return;
  const acct = state.account;
  const acctGen = state.accountGen;
  setBusy(true);
  try {
    const amt = parseEther("5");
    await sendTx(
      "step 1 of 3, mint 5 WBNBMock",
      { address: PINNED_RELEASE.wbnbMock, abi: ERC20_ABI, functionName: "mint", args: [acct, amt] },
      acct,
      acctGen
    );
    const currentAllow = await state.publicClient.readContract({
      address: PINNED_RELEASE.wbnbMock,
      abi: ERC20_ABI,
      functionName: "allowance",
      args: [acct, PINNED_RELEASE.cWBNB],
    });
    if (currentAllow !== amt) {
      await sendTx(
        "step 2 of 3, allow the cWBNB wrapper to take 5 WBNBMock",
        { address: PINNED_RELEASE.wbnbMock, abi: ERC20_ABI, functionName: "approve", args: [PINNED_RELEASE.cWBNB, amt] },
        acct,
        acctGen
      );
    }
    const rec = await sendTx(
      "step 3 of 3, wrap 5 WBNBMock into cWBNB",
      { address: PINNED_RELEASE.cWBNB, abi: WRAPPER_ABI, functionName: "wrap", args: [acct, amt] },
      acct,
      acctGen
    );
    setBanner(["Minted & wrapped 5.00 cWBNB into your encrypted ERC-7984 balance (", { tx: rec.transactionHash }, ")."], "ok", acctGen);
    await refreshWalletReadiness();
  } catch (err) {
    reportError("cWBNB Faucet failed", err, acctGen);
  } finally {
    setBusy(false);
  }
}

async function handleApproveOperators() {
  if (!canWriteOnChain()) return;
  const acct = state.account;
  const acctGen = state.accountGen;
  setBusy(true);
  try {
    // Re-verify pinned wiring immediately prior to operator delegation (Web H-01)
    const ok = await verifyOnChainWiring();
    if (!ok) throw new Error("Pinned on-chain contract wiring verification failed; operator approval aborted.");
    const expiry = chainNowSec() + THIRTY_DAYS_SEC;
    const tokens = [
      ["cUSDC", PINNED_RELEASE.cUSDC],
      ["cWBNB", PINNED_RELEASE.cWBNB],
    ];
    const on = await Promise.all(
      tokens.map(([, address]) =>
        state.publicClient.readContract({ address, abi: WRAPPER_ABI, functionName: "isOperator", args: [acct, PINNED_RELEASE.vault] })
      )
    );
    // If only one half went through last time, ask for the missing half only. Otherwise set or renew both.
    const todo = on[0] !== on[1] ? tokens.filter((_, i) => !on[i]) : tokens;
    let rec;
    for (const [i, [name, address]] of todo.entries()) {
      rec = await sendTx(
        `step ${i + 1} of ${todo.length}, let the vault ${shortHex(PINNED_RELEASE.vault)} use your ${name} for 30 days`,
        { address, abi: WRAPPER_ABI, functionName: "setOperator", args: [PINNED_RELEASE.vault, expiry] },
        acct,
        acctGen
      );
    }
    setBanner(["Pinned AntiphaseVault authorized for 30 days on both cUSDC & cWBNB (", { tx: rec.transactionHash }, ")."], "ok", acctGen);
    await refreshWalletReadiness();
  } catch (err) {
    reportError("Operator authorization failed", err, acctGen);
  } finally {
    setBusy(false);
  }
}

async function handleRevokeOperators() {
  if (!canRevokePinned()) return;
  const acct = state.account;
  const acctGen = state.accountGen;
  setBusy(true);
  try {
    await sendTx(
      `step 1 of 2, remove the vault ${shortHex(PINNED_RELEASE.vault)} from your cUSDC`,
      { address: PINNED_RELEASE.cUSDC, abi: WRAPPER_ABI, functionName: "setOperator", args: [PINNED_RELEASE.vault, 0] },
      acct,
      acctGen
    );
    const rec = await sendTx(
      `step 2 of 2, remove the vault ${shortHex(PINNED_RELEASE.vault)} from your cWBNB`,
      { address: PINNED_RELEASE.cWBNB, abi: WRAPPER_ABI, functionName: "setOperator", args: [PINNED_RELEASE.vault, 0] },
      acct,
      acctGen
    );
    setBanner(["Pinned Vault operator authority revoked on both cUSDC & cWBNB (", { tx: rec.transactionHash }, ")."], "ok", acctGen);
    await refreshWalletReadiness();
  } catch (err) {
    reportError("Revoke failed", err, acctGen);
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
  const slicesInput = $("input-slices");
  const estEl = $("input-estimate");
  const twapWrap = $("twap-slices-wrap");
  const twapHint = $("twap-total-hint");
  const quickPills = $("quick-amounts");
  const slicesVal = Math.max(2, Math.min(16, Math.floor(Number(slicesInput?.value) || 4)));
  const priceE6 = state.oracleStatus === "live" ? state.priceE6 : 0n;

  twapWrap?.classList.toggle("hidden", state.mode !== "twap");
  quickPills?.classList.toggle("hidden", state.side === "decoy");
  // Derive BOTH amount & slice input disabled states on every transition (closes Web L-04)
  if (slicesInput) slicesInput.disabled = state.busy || state.mode !== "twap";

  let parsed = 0n;
  let parseErr = null;
  if (state.side !== "decoy") {
    try {
      parsed = parseUnits6(amtInput?.value || "0");
    } catch (e) {
      parseErr = e.message;
    }
  }

  const pctPending = isPercentPending();
  const pctHint = `Uses ${percentLabel(state.amountPct)}. The exact amount shows once you open your balance or submit.`;

  if (state.side === "buy") {
    if (lbl) lbl.textContent = state.mode === "twap" ? "BUY SLICE PER EPOCH (cUSDC)" : "BUY SLICE AMOUNT (cUSDC)";
    if (unit) unit.textContent = "cUSDC";
    if (amtInput) amtInput.disabled = state.busy;
    if (pctPending) {
      if (estEl) estEl.textContent = pctHint;
    } else if (parseErr) {
      if (estEl) estEl.textContent = parseErr;
    } else if (priceE6 > 0n) {
      const estWbnbE6 = (parsed * 1_000_000n) / priceE6;
      const belowMin = parsed > 0n && parsed < state.minActiveBuyUsdc;
      if (estEl) {
        estEl.textContent = belowMin
          ? `Est. ~${fmtE6(estWbnbE6, 6)} cWBNB · Single order below Ep #${state.currentEpochId || "—"} $${fmtE6(state.minActiveBuyUsdc, 0)} cumulative active floor`
          : `Est. midpoint fill: ~${fmtE6(estWbnbE6, 6)} cWBNB @ $${fmtE6(priceE6, 2)}/BNB`;
      }
    } else if (estEl) {
      estEl.textContent =
        state.oracleStatus === "stale"
          ? "Chainlink feed stale (>1h) — settlement paused"
          : "Live Chainlink price unavailable (RPC sync pending)";
    }
    if (twapHint) {
      const total = parsed * BigInt(slicesVal);
      twapHint.textContent = pctPending
        ? `Upfront encrypted escrow: ${percentLabel(state.amountPct)}, split over ${slicesVal} epochs`
        : total > MAX_UINT64
          ? "Total exceeds uint64 confidential limit"
          : `Upfront encrypted escrow: ${fmtE6(total, 2)} cUSDC (${slicesVal} epochs)`;
    }
  } else if (state.side === "sell") {
    if (lbl) lbl.textContent = state.mode === "twap" ? "SELL SLICE PER EPOCH (cWBNB)" : "SELL SLICE AMOUNT (cWBNB)";
    if (unit) unit.textContent = "cWBNB";
    if (amtInput) amtInput.disabled = state.busy;
    if (pctPending) {
      if (estEl) estEl.textContent = pctHint;
    } else if (parseErr) {
      if (estEl) estEl.textContent = parseErr;
    } else if (priceE6 > 0n) {
      const estUsdcE6 = (parsed * priceE6) / 1_000_000n;
      const belowMin = parsed > 0n && parsed < state.minActiveSellWbnb;
      if (estEl) {
        estEl.textContent = belowMin
          ? `Est. ~$${fmtE6(estUsdcE6, 2)} cUSDC · Single order below Ep #${state.currentEpochId || "—"} ${fmtE6(state.minActiveSellWbnb, 3)} cWBNB cumulative active floor`
          : `Est. midpoint fill: ~$${fmtE6(estUsdcE6, 2)} cUSDC @ $${fmtE6(priceE6, 2)}/BNB`;
      }
    } else if (estEl) {
      estEl.textContent =
        state.oracleStatus === "stale"
          ? "Chainlink feed stale (>1h) — settlement paused"
          : "Live Chainlink price unavailable (RPC sync pending)";
    }
    if (twapHint) {
      const total = parsed * BigInt(slicesVal);
      twapHint.textContent = pctPending
        ? `Upfront encrypted escrow: ${percentLabel(state.amountPct)}, split over ${slicesVal} epochs`
        : total > MAX_UINT64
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
      btn.textContent = `1. OPEN EPOCH #${state.currentEpochId + 1}, 2. THEN ORDER`;
    } else if (!state.account) {
      btn.textContent = "CONNECT A WALLET TO ORDER";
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

  if (state.mode === "single" && isCurrentEpochWindowElapsed()) {
    await handleCloseEpoch(state.currentEpochId);
    return;
  }

  // Snapshot ALL composer inputs & identity at click time (closes Web M1)
  const snap = {
    account: state.account,
    accountGen: state.accountGen,
    mode: state.mode,
    side: state.side,
    rawAmountStr: String($("input-amount")?.value ?? "0"),
    rawSlicesStr: String($("input-slices")?.value ?? "4"),
    epochId: state.currentEpochId,
    closesAt: state.currentEpochClosesAt,
    // A share picked before the balance was opened: the preflight below decrypts the balance and turns it into an amount
    pct: isPercentPending() ? state.amountPct : null,
  };

  setBusy(true);
  try {
    if (snap.epochId <= 0) throw new Error("Epoch state not loaded yet.");
    if (snap.mode === "single" && chainNowSec() >= snap.closesAt) {
      throw new Error(`Epoch #${snap.epochId} just ended. Open Epoch #${snap.epochId + 1}, then submit again.`);
    }

    let slices = 1;
    if (snap.mode === "twap") {
      const parsedSlices = Number(parsePositiveIntString(snap.rawSlicesStr, "TWAP slices"));
      if (parsedSlices < 2 || parsedSlices > 16) throw new Error("TWAP slices must be an integer between 2 and 16.");
      slices = parsedSlices;
    }

    snap.setAmount = (scaled) => {
      if (snap.side !== "decoy" && scaled <= 0n) {
        throw new Error("Enter a positive amount (>= 0.000001) or select DECOY (0, 0).");
      }
      if (scaled * BigInt(slices) > MAX_UINT64) {
        throw new Error("Total escrowed amount (slice × epochs) exceeds uint64 confidential limit.");
      }
      snap.buySlice = snap.side === "buy" ? scaled : 0n;
      snap.sellSlice = snap.side === "sell" ? scaled : 0n;
      snap.totalBuyNeed = snap.buySlice * BigInt(slices);
      snap.totalSellNeed = snap.sellSlice * BigInt(slices);
    };
    snap.resolvePercent = (balUsdc, balWbnb) => {
      const balance = snap.side === "buy" ? balUsdc : balWbnb;
      const unit = snap.side === "buy" ? "cUSDC" : "cWBNB";
      if (balance === 0n) throw new Error(`You have no ${unit} yet. Get test ${unit} first.`);
      const scaled = percentAmount(balance, snap.pct, slices);
      snap.setAmount(scaled);
      $("input-amount").value = fmtE6(scaled, 6).replaceAll(",", "");
    };
    if (snap.pct === null) snap.setAmount(snap.side === "decoy" ? 0n : parseUnits6(snap.rawAmountStr));

    await checkOperatorsAndUniformBalances(snap);

    if (!state.account || !eqAddr(state.account, snap.account) || state.accountGen !== snap.accountGen) {
      throw new Error("Wallet changed during preflight; submission cancelled.");
    }

    setBanner("Generating FHE ciphertexts & ZKPoK in browser via Zama SDK…", "info", snap.accountGen);
    const sdk = await getZamaSdk();
    const { encryptedValues, inputProof } = await sdk.encrypt({
      values: [
        { value: snap.buySlice, type: "euint64" },
        { value: snap.sellSlice, type: "euint64" },
      ],
      contractAddress: PINNED_RELEASE.vault,
      userAddress: snap.account,
    });

    if (snap.mode === "single") {
      // Preflight, permit signature and proof can outlast the 90s window: stop here instead of sending a tx that reverts
      if (chainNowSec() >= snap.closesAt) {
        throw new Error(`Epoch #${snap.epochId} ended while your order was being encrypted, so nothing was sent. Open Epoch #${snap.epochId + 1}, then submit again.`);
      }
      const rec = await sendTx(
        snap.side === "decoy"
          ? `submit a DECOY of 0 tokens to Epoch #${snap.epochId}`
          : `submit ${snap.side.toUpperCase()} ${fmtE6(snap.buySlice || snap.sellSlice, 6)} ${snap.side === "buy" ? "cUSDC" : "cWBNB"} to Epoch #${snap.epochId}`,
        {
          address: PINNED_RELEASE.vault,
          abi: VAULT_ABI,
          functionName: "submitIntent",
          args: [BigInt(snap.epochId), encryptedValues[0], encryptedValues[1], inputProof],
        },
        snap.account,
        snap.accountGen
      );
      noteSent(snap.epochId, snap.side);
      setBanner(
        [
          `Tx included in Epoch #${snap.epochId} (`,
          { tx: rec.transactionHash },
          ") · gasUsed: ",
          { mono: String(rec.gasUsed) },
          " · logs: ",
          { mono: String(rec.logs.length) },
          ". Verify credited cumulative position in Audit tab.",
        ],
        "ok",
        snap.accountGen
      );
    } else {
      const startEpoch = chainNowSec() >= snap.closesAt ? snap.epochId + 1 : snap.epochId;
      const rec = await sendTx(
        `create a ${slices}-epoch TWAP schedule from Epoch #${startEpoch}`,
        {
          address: PINNED_RELEASE.vault,
          abi: VAULT_ABI,
          functionName: "createSchedule",
          args: [encryptedValues[0], encryptedValues[1], inputProof, slices, BigInt(startEpoch)],
        },
        snap.account,
        snap.accountGen
      );
      setBanner(
        [
          `TWAP schedule tx included starting Epoch #${startEpoch} (`,
          { tx: rec.transactionHash },
          "). Use DECRYPT ESCROW on the schedule card to verify credited balance.",
        ],
        "ok",
        snap.accountGen
      );
    }

    state.lastSide = snap.side;
    // Back to the default size: a share of what is left after this order is not what the user picked
    state.amountPct = null;
    state.amountTouched = false;

    await refreshChainState();
    // Show the epoch that was just joined, so CLOSE / FINALIZE / CLAIM act on it
    await loadInspectedEpoch(snap.mode === "single" ? snap.epochId : state.inspectedEpochId);
    await loadSchedules();
  } catch (err) {
    reportError("Submission failed", err, snap.accountGen);
  } finally {
    setBusy(false);
  }
}

async function handleCloseEpoch(explicitEpochId = null) {
  if (!canWriteOnChain()) return;
  const targetId = explicitEpochId ?? state.inspectedEpoch?.epochId;
  if (!targetId) return;
  const acct = state.account;
  const acctGen = state.accountGen;
  setBusy(true);
  try {
    const rec = await sendTx(
      `close Epoch #${targetId} and open the next one`,
      { address: PINNED_RELEASE.vault, abi: VAULT_ABI, functionName: "closeEpoch", args: [BigInt(targetId)] },
      acct,
      acctGen
    );
    await refreshChainState();
    await loadInspectedEpoch(targetId);
    setBanner(
      state.inspectedEpoch?.status === 3 && state.inspectedEpoch.submissionCount === 0
        ? [`Epoch #${targetId} had no orders. Epoch #${state.currentEpochId} is open now (`, { tx: rec.transactionHash }, "). Your order is not sent yet: submit it next."]
        : state.inspectedEpoch?.status === 3
        ? [`Epoch #${targetId} auto-aborted (below quorum or past 10m close grace; `, { tx: rec.transactionHash }, "). Claim 100% refund."]
        : [`Epoch #${targetId} closed for Zama KMS public decryption (`, { tx: rec.transactionHash }, "). Next epoch auto-opened."],
      "ok",
      acctGen
    );
  } catch (err) {
    reportError("closeEpoch failed", err, acctGen);
  } finally {
    setBusy(false);
  }
}

async function handleFinalizeEpoch() {
  if (!canWriteOnChain() || !state.inspectedEpoch) return;
  const targetId = state.inspectedEpoch.epochId;
  const acct = state.account;
  const acctGen = state.accountGen;
  setBusy(true);
  try {
    const handles = await state.publicClient.readContract({
      address: PINNED_RELEASE.vault,
      abi: VAULT_ABI,
      functionName: "getEpochDecryptHandles",
      args: [BigInt(targetId)],
    });

    setBanner("Requesting threshold public decryption proof from Zama Testnet KMS relayer…", "info", acctGen);
    const t0 = Date.now();
    const sdk = await getZamaSdk();
    const { clearValues, abiEncodedClearValues, decryptionProof } = await sdk.decryption.decryptPublicValues([...handles]);
    const ms = Date.now() - t0;

    setBanner(
      `Zama KMS proof received in ${(ms / 1000).toFixed(1)}s (quorum=${clearValues[handles[0]]}, netWbnb=${clearValues[handles[1]]}, netUsdc=${clearValues[handles[2]]}). Submitting finalizeEpoch…`,
      "info",
      acctGen
    );

    const rec = await sendTx(
      `finalize Epoch #${targetId} with the Zama proof`,
      {
        address: PINNED_RELEASE.vault,
        abi: VAULT_ABI,
        functionName: "finalizeEpoch",
        args: [BigInt(targetId), abiEncodedClearValues, decryptionProof],
      },
      acct,
      acctGen
    );
    await refreshChainState();
    await loadInspectedEpoch(targetId);
    setBanner(
      state.inspectedEpoch?.status === 3
        ? [`Epoch #${targetId}: KMS proof verified, but fewer than ${state.inspectedEpoch.minQuorum} active wallets met the notional floor (`, { tx: rec.transactionHash }, "). Claim your full refund."]
        : [`Epoch #${targetId} finalized & KMS proof verified on-chain (`, { tx: rec.transactionHash }, ")!"],
      "ok",
      acctGen
    );
  } catch (err) {
    reportError("finalizeEpoch failed", err, acctGen);
  } finally {
    setBusy(false);
  }
}

async function handleAbortEpoch() {
  if (!canWriteOnChain() || !state.inspectedEpoch) return;
  const ep = state.inspectedEpoch;
  const targetId = ep.epochId;
  const acct = state.account;
  const acctGen = state.accountGen;
  setBusy(true);
  try {
    const nowSec = chainNowSec();
    const isKmsTimeout = ep.status === 1 && ep.closedAt > 0 && nowSec >= ep.closedAt + DECRYPT_TIMEOUT_SEC;
    const isStaleOracle = ep.status === 0 && nowSec >= ep.closesAt && state.oracleStatus === "stale";

    if (isKmsTimeout) {
      // Simulate recovery call before prompting wallet signature (Web L-01)
      await state.publicClient.simulateContract({
        address: PINNED_RELEASE.vault,
        abi: VAULT_ABI,
        functionName: "abortStaleEpoch",
        args: [BigInt(targetId)],
        account: acct,
      });
      const rec = await sendTx(
        `cancel Epoch #${targetId} after the 1h decryption timeout`,
        { address: PINNED_RELEASE.vault, abi: VAULT_ABI, functionName: "abortStaleEpoch", args: [BigInt(targetId)] },
        acct,
        acctGen
      );
      await refreshChainState();
      await loadInspectedEpoch(targetId);
      setBanner([`Epoch #${targetId} aborted via 1h KMS timeout escape hatch (`, { tx: rec.transactionHash }, "). 100% refunds claimable."], "ok", acctGen);
    } else if (isStaleOracle) {
      await state.publicClient.simulateContract({
        address: PINNED_RELEASE.vault,
        abi: VAULT_ABI,
        functionName: "abortEpochOnStaleOracle",
        args: [BigInt(targetId)],
        account: acct,
      });
      const rec = await sendTx(
        `cancel Epoch #${targetId} because the price feed is stale`,
        { address: PINNED_RELEASE.vault, abi: VAULT_ABI, functionName: "abortEpochOnStaleOracle", args: [BigInt(targetId)] },
        acct,
        acctGen
      );
      await refreshChainState();
      await loadInspectedEpoch(targetId);
      setBanner([`Epoch #${targetId} aborted cleanly on stale oracle (`, { tx: rec.transactionHash }, "). Next epoch opened & refunds claimable."], "ok", acctGen);
    } else {
      throw new Error("Epoch is not eligible for 1h KMS timeout abort or stale-oracle abort.");
    }
  } catch (err) {
    reportError("Abort failed", err, acctGen);
  } finally {
    setBusy(false);
  }
}

async function handleClaimEpoch() {
  if (!canWriteOnChain() || !state.inspectedEpoch) return;
  const targetId = state.inspectedEpoch.epochId;
  const acct = state.account;
  const acctGen = state.accountGen;
  setBusy(true);
  try {
    const rec = await sendTx(
      `collect your tokens from Epoch #${targetId}`,
      { address: PINNED_RELEASE.vault, abi: VAULT_ABI, functionName: "claim", args: [BigInt(targetId)] },
      acct,
      acctGen
    );
    setBanner(
      [`Epoch #${targetId} claimed (`, { tx: rec.transactionHash }, ") · gasUsed: ", { mono: String(rec.gasUsed) }, "."],
      "ok",
      acctGen
    );
    await loadInspectedEpoch(targetId);
  } catch (err) {
    reportError("Claim failed", err, acctGen);
  } finally {
    setBusy(false);
  }
}

async function handleLoadReceiptHandles() {
  if (!state.deploy) return;
  clearReceiptOutput("Loading ciphertext handles…");
  // Capture single selection generation covering chain, signer, epoch and trader (closes Web M-01)
  const reqSeq = state.receiptSeq;
  const reqAcct = state.account;
  const reqChain = state.walletChainId;
  const box = $("receipt-output");
  try {
    const epId = parsePositiveIntString($("receipt-epoch-id")?.value, "Epoch ID");
    const trader = ($("receipt-trader-addr")?.value || state.account || "").trim();
    if (!isNonZeroAddress(trader)) {
      throw new Error("Enter a valid non-zero 0x trader address (or connect your wallet).");
    }

    const calls = [
      state.publicClient.readContract({
        address: PINNED_RELEASE.vault,
        abi: VAULT_ABI,
        functionName: "getPositionHandles",
        args: [epId, trader],
      }),
    ];
    const checkAudit = Boolean(reqAcct && !eqAddr(reqAcct, trader));
    if (checkAudit) {
      calls.push(
        state.publicClient.readContract({
          address: PINNED_RELEASE.vault,
          abi: VAULT_ABI,
          functionName: "isAuditAccessCurrent",
          args: [epId, trader, reqAcct],
        })
      );
    }

    const results = await Promise.all(calls);
    // Reject late out-of-order handle reads before mutating cache or DOM (closes Web M-01)
    if (reqSeq !== state.receiptSeq || !eqAddr(state.account, reqAcct) || state.walletChainId !== reqChain) {
      return;
    }

    const [initialized, claimed, hBuy, hSell, hOutUsdc, hOutWbnb] = results[0];
    const auditCurrent = checkAudit ? Boolean(results[1]) : null;
    state.lastReceiptHandles = {
      receiptSeq: reqSeq,
      chainId: reqChain,
      viewer: reqAcct,
      epId,
      trader,
      initialized,
      claimed,
      hBuy,
      hSell,
      hOutUsdc,
      hOutWbnb,
    };

    box.textContent = "";
    const title = document.createElement("div");
    title.className = "h-title";
    const auditLabel =
      auditCurrent === null
        ? ""
        : auditCurrent
        ? " · AUDITOR ACL: CURRENT"
        : " · AUDITOR ACL: NOT CURRENT (NEEDS GRANT/REFRESH)";
    title.textContent = `EPOCH #${epId.toString()} · ${shortHex(trader)} (${
      initialized ? (claimed ? "CLAIMED — ALL 4 HANDLES GRANTABLE" : "PENDING CLAIM — INPUT HANDLES ONLY") : "NO POSITION"
    })${auditLabel}`;
    box.appendChild(title);

    const rows = [
      ["Input buyUsdc handle (cumulative)", shortHex(hBuy, 14, 10)],
      ["Input sellWbnb handle (cumulative)", shortHex(hSell, 14, 10)],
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
    decBox.dataset.receiptSeq = String(reqSeq);
    decBox.className = "mt-12";
    box.appendChild(decBox);
  } catch (err) {
    // Late read error must never overwrite a newer selection (Web M-01)
    if (reqSeq !== state.receiptSeq) return;
    clearReceiptOutput(err?.shortMessage || err?.message || "Could not load handles.");
  }
}

async function handleUserDecrypt() {
  if (!canWriteOnChain()) return;
  setBusy(true); // before the first read, so a double click cannot start two decryptions
  // Always re-read: a position claimed since the last read has new receipt handles
  await handleLoadReceiptHandles();
  const h = state.lastReceiptHandles;
  if (!h || !h.initialized) {
    setBanner("No order found for that wallet and epoch.", "err", state.accountGen);
    setBusy(false);
    return;
  }

  const reqReceiptSeq = h.receiptSeq;
  const reqDecSeq = ++state.decryptSeq;
  const reqAccount = state.account;
  const reqChain = state.walletChainId;
  const reqAcctGen = state.accountGen;
  try {
    const sdk = await getZamaSdk();
    await ensurePermit(sdk);
    setBanner("Decrypting this receipt via Zama KMS…", "info", reqAcctGen);
    const items = [
      { encryptedValue: h.hBuy, contractAddress: PINNED_RELEASE.vault },
      { encryptedValue: h.hSell, contractAddress: PINNED_RELEASE.vault },
    ];
    if (h.claimed && !isZeroHandle(h.hOutUsdc) && !isZeroHandle(h.hOutWbnb)) {
      items.push({ encryptedValue: h.hOutUsdc, contractAddress: PINNED_RELEASE.vault });
      items.push({ encryptedValue: h.hOutWbnb, contractAddress: PINNED_RELEASE.vault });
    }
    const vals = await sdk.decryption.decryptValues(items);

    // Strictly validate receiptSeq + decryptSeq + account + chain before touching DOM (closes Web M-01)
    if (
      reqDecSeq !== state.decryptSeq ||
      reqReceiptSeq !== state.receiptSeq ||
      !state.account ||
      !eqAddr(state.account, reqAccount) ||
      state.walletChainId !== reqChain
    ) {
      clearBanner(); // another receipt was selected meanwhile
      return;
    }

    for (const item of items) {
      if (vals[item.encryptedValue] === undefined) {
        throw new Error("KMS response omitted one or more requested ciphertext handles.");
      }
    }

    const outEl = $("receipt-decrypted-box");
    if (outEl && outEl.dataset.receiptSeq === String(reqReceiptSeq)) {
      outEl.textContent = "";
      const fp = document.createElement("div");
      fp.className = "privacy-footprint";
      const rows = [
        ["Decrypted BUY Input (Cumulative)", `${fmtE6(BigInt(vals[h.hBuy]), 6)} cUSDC`, "text-buy"],
        ["Decrypted SELL Input (Cumulative)", `${fmtE6(BigInt(vals[h.hSell]), 6)} cWBNB`, "text-sell"],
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
    setBanner("Authorized EIP-712 decryption succeeded via live Zama KMS!", "ok", reqAcctGen);
  } catch (err) {
    if (reqDecSeq !== state.decryptSeq || reqReceiptSeq !== state.receiptSeq) {
      clearBanner();
      return;
    }
    reportError("ACL / Decryption rejected by Zama KMS", err, reqAcctGen);
  } finally {
    setBusy(false);
  }
}

async function handleGrantAudit() {
  if (!canWriteOnChain()) return;
  const acct = state.account;
  const acctGen = state.accountGen;
  setBusy(true);
  try {
    const epId = parsePositiveIntString($("audit-epoch-id")?.value, "Epoch ID");
    const auditor = ($("audit-address")?.value || "").trim();
    if (!isNonZeroAddress(auditor)) {
      throw new Error("Enter a valid non-zero 0x auditor wallet address.");
    }
    const rec = await sendTx(
      `let ${shortHex(auditor)} read your Epoch #${epId.toString()} receipt`,
      { address: PINNED_RELEASE.vault, abi: VAULT_ABI, functionName: "grantAuditAccess", args: [epId, auditor] },
      acct,
      acctGen
    );
    setBanner(
      [`Scoped audit access granted for Epoch #${epId.toString()} current handles (`, { tx: rec.transactionHash }, "). Re-grant after claiming or adding slices to keep isAuditAccessCurrent true."],
      "ok",
      acctGen
    );
  } catch (err) {
    reportError("grantAuditAccess failed", err, acctGen);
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
  const pastCloseGrace = status === 0 && nowSec > Number(ep.closesAt) + MAX_CLOSE_GRACE_SEC;
  const kmsTimedOut = status === 1 && ep.closedAt > 0 && nowSec >= Number(ep.closedAt) + DECRYPT_TIMEOUT_SEC;
  // ONLY enable stale-oracle abort when oracle is explicitly confirmed stale (NOT on RPC errors — closes Web L-01!)
  const staleOracleAbortable = status === 0 && elapsed && state.oracleStatus === "stale";

  if (btnClose) {
    btnClose.disabled = !(
      status === 0 &&
      elapsed &&
      (ep.submissionCount < ep.minQuorum || pastCloseGrace || state.oracleStatus === "live")
    );
  }
  if (btnFin) btnFin.disabled = status !== 1;
  if (btnClaim) {
    const settled = status === 2 || status === 3;
    const pos = state.inspectedPosition;
    btnClaim.disabled = !settled || !pos?.initialized || pos.claimed;
    btnClaim.textContent = settled && pos?.claimed ? "3. ALREADY CLAIMED" : settled && pos && !pos.initialized ? "3. NOTHING TO CLAIM" : "3. CLAIM / REFUND";
  }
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
  state.inspectedPosition = null;
  if ($("btn-claim-epoch")) $("btn-claim-epoch").textContent = "3. CLAIM / REFUND";
  if ($("ep-status")) $("ep-status").textContent = label;
  ["ep-subs", "ep-price", "ep-quorum", "ep-net-wbnb", "ep-net-usdc", "ep-h-buy", "ep-h-sell", "ep-h-pub"].forEach((id) => {
    if ($(id)) $(id).textContent = "—";
  });
  updateEpochActionButtons();
}

async function loadInspectedEpoch(epochId, { quiet = false } = {}) {
  const seq = ++state.epochLoadSeq;
  const parsed = Math.max(1, Math.floor(Number(epochId) || 1));
  const reqAcct = state.account;
  state.inspectedEpochId = parsed;
  if (!quiet) {
    state.inspectedLoading = true;
    if ($("inspect-epoch-id")) $("inspect-epoch-id").value = String(parsed);

    // Clear stale metadata while loading (closes Web L1)
    clearEpochInspectorDisplay("Loading…");
  }

  document.querySelectorAll("[data-jump-ep]").forEach((b) => {
    b.classList.toggle("active", Number(b.dataset.jumpEp) === parsed);
  });
  const curBtn = $("btn-load-current");
  if (curBtn) {
    curBtn.classList.toggle("active", parsed === state.currentEpochId);
    curBtn.textContent = `CURRENT #${state.currentEpochId || "—"}`;
  }

  try {
    const [sum, ciph, pos] = await Promise.all([
      state.publicClient.readContract({
        address: PINNED_RELEASE.vault,
        abi: VAULT_ABI,
        functionName: "getEpochSummary",
        args: [BigInt(parsed)],
      }),
      state.publicClient.readContract({
        address: PINNED_RELEASE.vault,
        abi: VAULT_ABI,
        functionName: "getEpochCiphertexts",
        args: [BigInt(parsed)],
      }),
      reqAcct
        ? state.publicClient.readContract({
            address: PINNED_RELEASE.vault,
            abi: VAULT_ABI,
            functionName: "getPositionHandles",
            args: [BigInt(parsed), reqAcct],
          })
        : null,
    ]);

    if (seq !== state.epochLoadSeq) return;
    state.inspectedLoading = false;
    state.inspectedPosition =
      pos && state.account && eqAddr(state.account, reqAcct) ? { initialized: Boolean(pos[0]), claimed: Boolean(pos[1]) } : null;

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
      ep.status === 3
        ? `NOT SETTLED (min k=${ep.minQuorum})` // below quorum, late close or timeout: the chain does not say which
        : ep.status === 2
        ? `${ep.quorumMet ? "MET" : "NOT MET"} (min k=${ep.minQuorum})`
        : `Encrypted k ≥ ${ep.minQuorum}`;
    $("ep-net-wbnb").textContent =
      ep.status === 2 ? `${fmtE6(ep.clearedNetWbnb, 6)} cWBNB` : ep.status === 3 ? "0 (Masked Abort)" : "Encrypted";
    $("ep-net-usdc").textContent =
      ep.status === 2 ? `${fmtE6(ep.clearedNetUsdc, 6)} cUSDC` : ep.status === 3 ? "0 (Masked Abort)" : "Encrypted";

    $("ep-h-buy").textContent = shortHex(ciph[0], 14, 10);
    $("ep-h-sell").textContent = shortHex(ciph[1], 14, 10);
    $("ep-h-pub").textContent = isZeroHandle(ciph[3])
      ? "Pending closeEpoch"
      : `${shortHex(ciph[3], 8, 4)} | ${shortHex(ciph[4], 8, 4)} | ${shortHex(ciph[5], 8, 4)}`;

    updateEpochActionButtons();
  } catch {
    if (seq !== state.epochLoadSeq) return;
    if (quiet && state.inspectedEpoch) return; // keep the last good view on a transient RPC error
    state.inspectedLoading = false;
    clearEpochInspectorDisplay("RPC load failed");
  }
}

async function renderScheduleCard(id) {
  const sc = await state.publicClient.readContract({
    address: PINNED_RELEASE.vault,
    abi: VAULT_ABI,
    functionName: "schedules",
    args: [BigInt(id)],
  });
  const owner = sc[0];
  const active = sc[1];
  const totalSlices = Number(sc[2]);
  const execSlices = Number(sc[3]);
  const nextEpochId = Number(sc[4]);
  const handles = {
    sliceBuyUsdc: sc[5],
    sliceSellWbnb: sc[6],
    remainingBuyUsdc: sc[7],
    remainingSellWbnb: sc[8],
  };
  const pct = totalSlices > 0 ? Math.round((execSlices / totalSlices) * 100) : 0;
  const elapsed = isCurrentEpochWindowElapsed();
  const due = active && state.currentEpochId >= nextEpochId && !elapsed;
  const isOwner = state.account && eqAddr(owner, state.account);
  const lock = state.busy ? " disabled" : "";

  return {
    id,
    active,
    handles,
    html: `
      <div class="sched-card mono" data-sched-card="${id}">
        <div class="sched-top">
          <span class="sched-id">SCHEDULE #${String(id).padStart(2, "0")} &middot; ENCRYPTED TWAP</span>
          <span class="sched-owner">${addrLinkHtml(owner)}</span>
        </div>
        <div class="sched-meta">
          <span title="Counts slices dripped into epochs; slices in aborted epochs refund 100% via claim()">DRIPPED ${execSlices}/${totalSlices} (${pct}%)</span>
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
              isOwner && hasVerifiedWallet()
                ? `<button class="btn-micro mono" data-decrypt-sched-id="${id}" type="button"${lock}>DECRYPT ESCROW</button>`
                : ""
            }
            ${
              due && hasVerifiedWallet()
                ? `<button class="btn-micro mono" data-drip-id="${id}"${isOwner ? " data-own" : ""} type="button"${lock}>EXECUTE SLICE</button>`
                : ""
            }
            ${
              active && isOwner && hasVerifiedWallet()
                ? `<button class="btn-micro mono" data-cancel-id="${id}" type="button"${lock}>CANCEL</button>`
                : ""
            }
          </div>
        </div>
        <div class="sched-decrypted-slot hidden" data-sched-dec-slot="${id}"></div>
      </div>
    `,
  };
}

// Card status depends on the current epoch and on whether its window elapsed, so either change needs a re-render
function scheduleEpochKey() {
  return `${state.currentEpochId}:${isCurrentEpochWindowElapsed()}`;
}

function escrowKey(h) {
  return h ? `${state.accountGen}:${h.remainingBuyUsdc}:${h.remainingSellWbnb}` : "";
}

/* ------------------------------------------------------------------ */
/* Next-step guide & encrypted balance display                          */
/* ------------------------------------------------------------------ */
const GUIDE_SCAN_EPOCHS = 30; // how far back to look for an order that still needs CLOSE / FINALIZE / CLAIM
const GUIDE_OLD_EPOCHS = 1_200; // older epochs checked once per wallet
const GUIDE_SCAN_SCHEDULES = 12;
const WALLET_WAIT_SEC = 12; // then offer to stop waiting
const GUIDE_MIN_ORDER_SEC = 50; // encryption, wallet prompts and a counter slice rarely fit in less
const GUIDE_MIN_SLICE_SEC = 8;
const GUIDE_MIN_GAS_WEI = 500_000_000_000_000n; // 0.0005 tBNB
const TBNB_FAUCET_URL = "https://www.bnbchain.org/en/testnet-faucet";
// Seeded public schedules (JUDGES.md), 0.5 BNB per slice: #1 buys, #2 and #5 sell. The opposite side crosses the order.
const COUNTER_SCHEDULES = { buy: [2, 5, 1], sell: [1, 2, 5], decoy: [2, 5, 1] };

function resetGuide() {
  state.guideSeq += 1;
  state.guide = null;
  state.guidePending = false;
  state.guideRetries = 0;
  state.minBlock = 0n;
  state.balSeq += 1;
  state.bal = null;
  state.balHidden = false;
  state.balUpdating = false;
  state.sentIn = new Map();
  state.oldOrderIds = [];
  state.oldScanned = false;
  if (state.amountPct !== null) {
    // The amount came from the previous wallet's balance
    state.amountPct = null;
    state.amountTouched = false;
    applyPercent();
    applyDefaultAmount();
  }
}

/** Reads everything the guide needs at one block that already includes the user's last transaction. */
async function refreshGuide() {
  const seq = ++state.guideSeq;
  const acct = state.account;
  const gen = state.accountGen;
  if (!hasVerifiedWallet()) {
    renderGuide();
    return;
  }
  try {
    const blk = await state.publicClient.getBlockNumber({ cacheTime: 0 });
    if (blk < state.minBlock) throw new Error("RPC node is behind the last transaction");
    const read = (address, abi, functionName, args = []) =>
      state.publicClient.readContract({ address, abi, functionName, args, blockNumber: blk });
    const vault = (fn, args) => read(PINNED_RELEASE.vault, VAULT_ABI, fn, args);

    const cur = Number(await vault("currentEpochId"));
    const ids = [];
    for (let i = cur; i >= Math.max(1, cur - GUIDE_SCAN_EPOCHS + 1); i--) ids.push(i);
    ids.push(...state.oldOrderIds.filter((i) => i <= cur - GUIDE_SCAN_EPOCHS));
    const lastSchedule = Number(await vault("nextScheduleId")) - 1;
    const scheduleIds = [...COUNTER_SCHEDULES.buy];
    for (let i = lastSchedule; i > Math.max(0, lastSchedule - GUIDE_SCAN_SCHEDULES); i--) {
      if (!scheduleIds.includes(i)) scheduleIds.push(i);
    }

    const [gas, opUsdc, opWbnb, hUsdc, hWbnb, schedules, positions] = await Promise.all([
      state.publicClient.getBalance({ address: acct }),
      read(PINNED_RELEASE.cUSDC, WRAPPER_ABI, "isOperator", [acct, PINNED_RELEASE.vault]),
      read(PINNED_RELEASE.cWBNB, WRAPPER_ABI, "isOperator", [acct, PINNED_RELEASE.vault]),
      read(PINNED_RELEASE.cUSDC, WRAPPER_ABI, "confidentialBalanceOf", [acct]),
      read(PINNED_RELEASE.cWBNB, WRAPPER_ABI, "confidentialBalanceOf", [acct]),
      Promise.all(scheduleIds.map(async (id) => ({ id, sc: await vault("schedules", [BigInt(id)]) }))),
      Promise.all(ids.map(async (id) => ({ id, pos: await vault("getPositionHandles", [BigInt(id), acct]) }))),
    ]);

    const orders = await Promise.all(
      positions
        .filter(({ pos }) => pos[0] && !pos[1])
        .map(async ({ id }) => {
          const sum = await vault("getEpochSummary", [BigInt(id)]);
          return {
            epochId: id,
            status: Number(sum[0]),
            closesAt: Number(sum[2]),
            closedAt: Number(sum[3]),
            submissionCount: Number(sum[5]),
          };
        })
    );
    if (seq !== state.guideSeq || gen !== state.accountGen) return;

    const due = schedules.filter(({ sc }) => sc[1] && Number(sc[4]) <= cur);
    state.guide = {
      gas,
      opsOn: opUsdc && opWbnb,
      hUsdc,
      hWbnb,
      // A decoy this session sent moves no tokens: nothing to collect from it
      orders: orders.filter((o) => state.sentIn.get(o.epochId)?.real !== false),
      dueCounters: due.filter(({ id, sc }) => COUNTER_SCHEDULES.buy.includes(id) && !eqAddr(sc[0], acct)).map(({ id }) => id),
      ownTwap:
        schedules
          .filter(({ sc }) => sc[1] && eqAddr(sc[0], acct))
          .map(({ id, sc }) => ({ id, next: Number(sc[4]), left: Number(sc[2]) - Number(sc[3]) }))
          .sort((a, b) => a.next - b.next)[0] || null,
      epochId: cur,
    };
    state.guidePending = false;
    state.guideRetries = 0;
    renderGuide();
    if (state.bal && (state.bal.hUsdc !== hUsdc || state.bal.hWbnb !== hWbnb)) refreshBalances();
    if (!state.oldScanned) {
      state.oldScanned = true;
      scanOldOrders(cur - GUIDE_SCAN_EPOCHS);
    }
  } catch (err) {
    if (seq !== state.guideSeq) return;
    if (state.guideRetries < 6) {
      state.guideRetries += 1;
      setTimeout(() => {
        if (seq === state.guideSeq) refreshGuide();
      }, 1500);
    } else {
      state.guidePending = false; // the 15s refresh keeps trying
      console.warn("Guide refresh warning:", err);
    }
    renderGuide();
  }
}

/** Once per wallet: finds tokens still waiting in epochs older than the regular scan, so none are forgotten. */
async function scanOldOrders(newest) {
  const acct = state.account;
  const gen = state.accountGen;
  const found = [];
  try {
    for (let hi = newest; hi >= Math.max(1, newest - GUIDE_OLD_EPOCHS + 1); hi -= 60) {
      const ids = [];
      for (let i = hi; i > Math.max(0, hi - 60); i--) ids.push(i);
      const rows = await Promise.all(
        ids.map((id) =>
          state.publicClient.readContract({
            address: PINNED_RELEASE.vault,
            abi: VAULT_ABI,
            functionName: "getPositionHandles",
            args: [BigInt(id), acct],
          })
        )
      );
      if (gen !== state.accountGen) return;
      rows.forEach((pos, i) => pos[0] && !pos[1] && found.push(ids[i]));
    }
  } catch (err) {
    if (gen === state.accountGen) state.oldScanned = false; // the next refresh tries again
    console.warn("Older epoch scan warning:", err);
    return;
  }
  if (found.length === 0) return;
  state.oldOrderIds = found;
  refreshGuide();
}

// What this tab sent, kept across a reload (wallet apps reload pages often). It never leaves the device and goes with the tab.
const sentKey = () => `antiphase:sent:${(state.account || "").toLowerCase()}`;

function loadSent() {
  try {
    const rows = JSON.parse(sessionStorage.getItem(sentKey()) || "[]");
    return new Map(rows.filter(([id, v]) => Number.isInteger(id) && Number.isInteger(v?.count)));
  } catch {
    return new Map();
  }
}

function noteSent(epochId, side) {
  const s = state.sentIn.get(epochId) || { count: 0, real: false, side: null };
  const real = side !== "decoy";
  state.sentIn.set(epochId, { count: s.count + 1, real: s.real || real, side: real && side ? side : s.side });
  try {
    sessionStorage.setItem(sentKey(), JSON.stringify([...state.sentIn].slice(-8)));
  } catch {
    // Storage can be blocked: the guide then only knows this until the next reload
  }
}

/** Order that needs the user first: a live one, then one to close, then to finalize, then to collect. */
function pickOrder(orders) {
  const now = chainNowSec();
  const rank = (o) => (o.status === 0 ? (now < o.closesAt ? 0 : 1) : o.status === 1 ? 2 : 3);
  return [...orders].sort((a, b) => rank(a) - rank(b) || b.epochId - a.epochId)[0] || null;
}

async function onInspected(epochId, action) {
  await loadInspectedEpoch(epochId);
  if (state.inspectedEpoch?.epochId === epochId) await action();
}

function guideStep() {
  const step = (kicker, text, label, run = null) => ({ kicker, text, label, run });
  if (state.walletAsk) {
    return Date.now() - state.walletAsk.since < WALLET_WAIT_SEC * 1000
      ? step("CONFIRM IN YOUR WALLET", state.walletAsk.text, "WAITING")
      : step("CONFIRM IN YOUR WALLET", `${state.walletAsk.text} No prompt? Open your wallet app.`, "STOP WAITING", state.walletAsk.stop);
  }
  if (state.connecting) return step("CONNECTING", "Reading your wallet from the chain.", "PLEASE WAIT");
  if (!state.account) {
    return step("START", "Connect a wallet to place a private order on BSC Testnet.", "CONNECT WALLET", connectWallet);
  }
  if (state.walletChainId != null && state.walletChainId !== BSC_TESTNET_CHAIN_ID) {
    return step("NETWORK", "Your wallet is on another network. Switch it to BSC Testnet.", "SWITCH NETWORK", handleSwitchNetwork);
  }
  if (!state.wiringVerified) {
    return step("CHECKING", "Checking that the contracts match this release. Refresh if this takes long.", "REFRESH", () =>
      $("btn-refresh-chain")?.click()
    );
  }
  if (state.busy) return step("WORKING", "Nothing to do right now. The message above shows the progress.", "PLEASE WAIT");
  const g = state.guide;
  if (!g || state.guidePending) return step("UPDATING", "Reading your wallet from the chain.", "PLEASE WAIT");

  if (g.gas < GUIDE_MIN_GAS_WEI) {
    return step("GAS", "Your wallet needs a little tBNB to pay for gas. It is free from the BNB Chain faucet.", "OPEN tBNB FAUCET", () =>
      window.open(TBNB_FAUCET_URL, "_blank", "noopener,noreferrer")
    );
  }

  // An order in progress comes before setup: its tokens may be waiting to be collected
  const o = pickOrder(g.orders);
  if (o) {
    const n = o.epochId;
    const rem = o.closesAt - chainNowSec();
    if (o.status === 0 && rem > 0) {
      const kicker = `YOUR ORDER IS IN EPOCH #${n}`;
      // Unknown after a reload: assume one of the orders is the user's own
      const others = o.submissionCount - (state.sentIn.get(n)?.count ?? 1);
      if (others > 0) return step(kicker, "Another order is in too. You can settle when the timer ends.", `WAIT ${rem}s`);
      const counter = COUNTER_SCHEDULES[state.sentIn.get(n)?.side || state.lastSide || state.side].find((id) => g.dueCounters.includes(id));
      if (counter && rem >= GUIDE_MIN_SLICE_SEC) {
        return step(
          kicker,
          `It needs a second wallet. Run a slice of public schedule #${counter} as the other side. ${rem}s left.`,
          `EXECUTE SLICE #${counter}`,
          () => executeSlice(counter)
        );
      }
      return step(kicker, "Waiting for a second wallet. If nobody joins, you get everything back.", `WAIT ${rem}s`);
    }
    if (o.status === 0) {
      if (rem > -2) return step(`EPOCH #${n} IS OVER`, "Closing opens in a moment.", "PLEASE WAIT");
      // With enough orders in, closing snaps the price, so it needs a live feed
      const needsPrice = o.submissionCount >= state.currentEpochMinQuorum && -rem <= MAX_CLOSE_GRACE_SEC;
      if (needsPrice && state.oracleStatus === "stale") {
        return step(`EPOCH #${n} CANNOT SETTLE`, "The BNB price feed is too old. Cancel the epoch to get your order back.", "CANCEL EPOCH", () =>
          onInspected(n, handleAbortEpoch)
        );
      }
      if (needsPrice && state.oracleStatus !== "live") {
        return step(`EPOCH #${n} IS OVER`, "The network did not answer. Refresh, then close the epoch.", "REFRESH", () =>
          $("btn-refresh-chain")?.click()
        );
      }
      return step(`EPOCH #${n} IS OVER`, "Close it to settle your order.", `CLOSE EPOCH #${n}`, () => onInspected(n, () => handleCloseEpoch(n)));
    }
    if (o.status === 1) {
      return chainNowSec() >= o.closedAt + DECRYPT_TIMEOUT_SEC
        ? step(`EPOCH #${n} IS STUCK`, "Decryption took over an hour. Cancel the epoch to get your order back.", "CANCEL EPOCH", () =>
            onInspected(n, handleAbortEpoch)
          )
        : step(`EPOCH #${n} IS CLOSED`, "Ask Zama to decrypt the net result and settle it.", `FINALIZE EPOCH #${n}`, () =>
            onInspected(n, handleFinalizeEpoch)
          );
    }
    return o.status === 2
      ? step(`EPOCH #${n} IS SETTLED`, "Your tokens are ready to collect.", "COLLECT TOKENS", () => onInspected(n, handleClaimEpoch))
      : step(`EPOCH #${n} WAS CANCELLED`, "Your order did not trade. Take all of it back.", "TAKE REFUND", () =>
          onInspected(n, handleClaimEpoch)
        );
  }

  if (isZeroHandle(g.hUsdc)) {
    return step("SET UP 1 OF 4", "Get free test cUSDC. Your wallet asks 3 times.", "GET 2,000 cUSDC", handleFaucetUsdc);
  }
  if (isZeroHandle(g.hWbnb)) {
    return step("SET UP 2 OF 4", "Get free test cWBNB. Your wallet asks 3 times.", "GET 5 cWBNB", handleFaucetWbnb);
  }
  if (!g.opsOn) {
    return step("SET UP 3 OF 4", "Let the vault use your test tokens for 30 days. Your wallet asks twice.", "APPROVE VAULT", handleApproveOperators);
  }
  if (!state.bal) {
    return step("SET UP 4 OF 4", "Sign once to see your encrypted balance. Free, no gas.", "SHOW MY BALANCE", handleShowBalance);
  }

  if (state.oracleStatus !== "live") {
    return step("PAUSED", "The BNB price feed is not available right now, so orders cannot settle.", "REFRESH", () =>
      $("btn-refresh-chain")?.click()
    );
  }
  const rem = state.currentEpochClosesAt - chainNowSec();
  // Slices do not run by themselves, so the user's own schedule comes first, also after a reload.
  // Picking SINGLE in the form is how to place another order meanwhile.
  const own = g.ownTwap;
  if (own && (state.mode === "twap" || !state.modePicked)) {
    const kicker = `YOUR TWAP #${own.id}, ${own.left} ${own.left === 1 ? "SLICE" : "SLICES"} LEFT`;
    if (rem <= 0) {
      return step(kicker, "The last epoch is over. Open a new one to run the next slice.", "OPEN NEW EPOCH", () =>
        handleCloseEpoch(state.currentEpochId)
      );
    }
    if (own.next <= g.epochId && rem >= GUIDE_MIN_SLICE_SEC) {
      return step(kicker, `Run its next slice in this epoch. ${rem}s left.`, `EXECUTE SLICE #${own.id}`, () => executeSlice(own.id, true));
    }
    return step(kicker, "Its next slice runs in the epoch after this one.", `WAIT ${rem}s`);
  }
  let amt = 0n;
  try {
    amt = parseUnits6($("input-amount")?.value || "0");
  } catch {
    // shown by the composer
  }
  const need = amt * BigInt(readSlices());
  const isBuy = state.side === "buy";
  const unit = isBuy ? "cUSDC" : "cWBNB";
  if (state.side !== "decoy" && !state.balUpdating && (isBuy ? state.bal.usdc : state.bal.wbnb) === 0n) {
    return isBuy
      ? step("NO cUSDC LEFT", "Your cUSDC balance is 0. Get more test tokens to buy.", "GET 2,000 cUSDC", handleFaucetUsdc)
      : step("NO cWBNB LEFT", "Your cWBNB balance is 0. Get more test tokens to sell.", "GET 5 cWBNB", handleFaucetWbnb);
  }
  if (state.side !== "decoy" && amt === 0n) {
    return step("NEW ORDER", `Enter how much ${unit} to ${isBuy ? "pay" : "sell"}, or pick a share of your balance.`, "ENTER AMOUNT");
  }
  if (!state.balUpdating && state.side === "buy" && need > state.bal.usdc) {
    return step("NOT ENOUGH cUSDC", "This order is bigger than your balance. Lower the amount, or get more test tokens.", "GET 2,000 cUSDC", handleFaucetUsdc);
  }
  if (!state.balUpdating && state.side === "sell" && need > state.bal.wbnb) {
    return step("NOT ENOUGH cWBNB", "This order is bigger than your balance. Lower the amount, or get more test tokens.", "GET 5 cWBNB", handleFaucetWbnb);
  }
  if (state.mode === "twap") {
    return step("NEW TWAP", "Set the amount per epoch and the number of epochs below, then create the schedule.", "CREATE TWAP", handleSubmitIntent);
  }
  if (rem <= 0) {
    return step("NEW ORDER", "The last epoch is over. Open a new one, then you have 90 seconds to order.", "OPEN NEW EPOCH", handleSubmitIntent);
  }
  if (rem < GUIDE_MIN_ORDER_SEC) {
    return step("NEW ORDER", "This epoch ends too soon to encrypt an order. Open the next one after the timer.", `WAIT ${rem}s`);
  }
  if (state.side === "decoy") {
    return step("NEW ORDER", `Send a decoy: 0 tokens, looks like any other order. ${rem}s left.`, "SUBMIT DECOY", handleSubmitIntent);
  }
  if (isBuy ? amt < state.minActiveBuyUsdc : amt < state.minActiveSellWbnb) {
    const min = isBuy ? `$${fmtE6(state.minActiveBuyUsdc, 0)}` : `${fmtE6(state.minActiveSellWbnb, 2)} cWBNB`;
    return step("ORDER TOO SMALL", `Below ${min} it does not count as an active wallet, so the epoch would refund you. Raise the amount.`, "RAISE AMOUNT", () =>
      $("input-amount")?.focus()
    );
  }
  // Rounded, not truncated: 0.499999 reads as 0.5000
  const other = state.side === "buy" ? (amt * 1_000_000n) / state.priceE6 + 50n : (amt * state.priceE6) / 1_000_000n + 5_000n;
  return state.side === "buy"
    ? step("NEW ORDER", `Pay ${fmtE6(amt, 2)} cUSDC for about ${fmtE6(other, 4)} cWBNB, or change it below. ${rem}s left.`, "SUBMIT BUY", handleSubmitIntent)
    : step("NEW ORDER", `Sell ${fmtE6(amt, 4)} cWBNB for about ${fmtE6(other, 2)} cUSDC, or change it below. ${rem}s left.`, "SUBMIT SELL", handleSubmitIntent);
}

function renderGuide() {
  const s = guideStep();
  const put = (id, v) => {
    const el = $(id);
    if (el && el.textContent !== v) el.textContent = v;
  };
  put("guide-kicker", s.kicker);
  put("guide-text", s.text);
  put("btn-guide", s.label);
  const btn = $("btn-guide");
  if (btn) btn.disabled = !s.run;

  const g = state.guide;
  const b = state.bal;
  const cell = (handle, val, digits) => {
    if (!state.account || !g) return "—";
    if (isZeroHandle(handle)) return "0.00";
    return b && !state.balHidden ? fmtE6(val, digits) : "••••";
  };
  put("bal-usdc", cell(g?.hUsdc, b?.usdc, 2));
  put("bal-wbnb", cell(g?.hWbnb, b?.wbnb, 4));
  document.querySelector(".guide-bal")?.classList.toggle("updating", Boolean(b) && state.balUpdating);
  const show = $("btn-show-balance");
  if (show) {
    show.disabled = !g || state.busy || (isZeroHandle(g.hUsdc) && isZeroHandle(g.hWbnb));
    put("btn-show-balance", b && state.balUpdating ? "UPDATING" : b && !state.balHidden ? "HIDE" : "SHOW BALANCE");
  }
}

/** Decrypts BOTH balances together, so the request looks the same whichever side the user trades. */
async function loadBalances() {
  const acct = state.account;
  const gen = state.accountGen;
  const seq = ++state.balSeq;
  const [hUsdc, hWbnb] = await Promise.all(
    [PINNED_RELEASE.cUSDC, PINNED_RELEASE.cWBNB].map((address) =>
      state.publicClient.readContract({ address, abi: WRAPPER_ABI, functionName: "confidentialBalanceOf", args: [acct] })
    )
  );
  const [usdc, wbnb] = await decryptBalances(hUsdc, hWbnb);
  if (gen !== state.accountGen || seq !== state.balSeq) return false;
  state.bal = { usdc, wbnb, hUsdc, hWbnb };
  applyPercent(); // keep the chosen share right after the balance changed
  return true;
}

async function decryptBalances(hUsdc, hWbnb) {
  const items = [];
  if (!isZeroHandle(hUsdc)) items.push({ encryptedValue: hUsdc, contractAddress: PINNED_RELEASE.cUSDC });
  if (!isZeroHandle(hWbnb)) items.push({ encryptedValue: hWbnb, contractAddress: PINNED_RELEASE.cWBNB });
  if (items.length === 0) return [0n, 0n];
  const sdk = await getZamaSdk();
  await ensurePermit(sdk);
  const vals = await sdk.decryption.decryptValues(items);
  // A missing value is a failed read, never a zero balance
  const pick = (h) => {
    if (isZeroHandle(h)) return 0n;
    if (vals[h] === undefined) throw new Error("Zama returned no value for your balance. Try again.");
    return BigInt(vals[h]);
  };
  return [pick(hUsdc), pick(hWbnb)];
}

/** Silent refresh after a balance changed. The permit is already signed, so the wallet does not pop up. */
async function refreshBalances() {
  if (state.balUpdating || !state.bal) return;
  const gen = state.accountGen;
  state.balUpdating = true;
  renderGuide();
  try {
    await loadBalances();
  } catch (err) {
    console.warn("Balance refresh warning:", err); // handles still differ, so the next refresh retries
  } finally {
    if (gen === state.accountGen) state.balUpdating = false;
    renderGuide();
  }
}

async function handleShowBalance() {
  if (state.bal) {
    state.balHidden = !state.balHidden;
    renderGuide();
    return;
  }
  if (!canWriteOnChain()) return;
  const gen = state.accountGen;
  setBusy(true);
  try {
    await ensureBscTestnet();
    setBanner("Reading your encrypted balance…", "info", gen);
    if (await loadBalances()) {
      state.balHidden = false;
      setBanner("Balance decrypted. Only this browser can see it, and it updates after every action.", "ok", gen);
    }
  } catch (err) {
    reportError("Could not read your balance", err, gen);
  } finally {
    setBusy(false);
  }
}

async function handleSwitchNetwork() {
  if (state.connecting || state.busy) return;
  state.connecting = true;
  try {
    await ensureBscTestnet();
    clearBanner();
    renderGuide();
    refreshGuide();
    refreshWalletReadiness();
  } catch (err) {
    setBanner(errText("Could not switch network", err), "err", state.accountGen);
  } finally {
    state.connecting = false;
    renderGuide();
  }
}

async function executeSlice(scheduleId, own = false) {
  if (!canWriteOnChain()) return;
  const acct = state.account;
  const acctGen = state.accountGen;
  setBusy(true);
  try {
    const rec = await sendTx(
      `execute one slice of schedule #${scheduleId}`,
      {
        address: PINNED_RELEASE.vault,
        abi: VAULT_ABI,
        functionName: "executeScheduleSlice",
        args: [BigInt(scheduleId)],
      },
      acct,
      acctGen
    );
    if (own) noteSent(state.currentEpochId, state.lastSide === "decoy" ? null : state.lastSide);
    setBanner([`TWAP slice dripped into Epoch #${state.currentEpochId} (`, { tx: rec.transactionHash }, ")."], "ok", acctGen);
    await loadSchedules();
    await loadInspectedEpoch(state.currentEpochId);
  } catch (err) {
    reportError("Slice execution failed", err, acctGen);
  } finally {
    setBusy(false);
  }
}

/** Until the user edits it, the amount stays at 0.5 BNB: the size of the public schedules, so both sides cancel exactly. */
function applyDefaultAmount() {
  if (state.amountTouched || state.busy) return;
  const el = $("input-amount");
  if (!el) return;
  if (state.side === "sell") el.value = "0.50";
  else if (state.side === "buy" && state.oracleStatus === "live" && state.priceE6 > 0n) {
    el.value = fmtE6(state.priceE6 / 2n, 6).replaceAll(",", "");
  }
}

function readSlices() {
  return state.mode === "twap" ? Math.max(2, Math.min(16, Math.floor(Number($("input-slices")?.value) || 4))) : 1;
}

/** A TWAP escrows every slice up front, so the chosen share is split across them. */
function percentAmount(balance, pct, slices) {
  return (balance * BigInt(pct)) / 100n / BigInt(slices);
}

const percentLabel = (pct) => (pct === 100 ? "your whole balance" : `${pct}% of your balance`);
const isPercentPending = () => state.amountPct !== null && !state.bal && state.side !== "decoy";

/** Reflects the chosen share in the form. Without a decrypted balance the field stays empty until submit. */
function applyPercent() {
  document.querySelectorAll("[data-pct]").forEach((b) => {
    const on = Number(b.dataset.pct) === state.amountPct;
    b.classList.toggle("active", on);
    b.setAttribute("aria-pressed", String(on));
  });
  const el = $("input-amount");
  if (!el) return;
  el.placeholder = isPercentPending() ? (state.amountPct === 100 ? "MAX" : `${state.amountPct}%`) : "0.00";
  if (state.amountPct === null || state.busy || state.side === "decoy") return;
  el.value = state.bal
    ? fmtE6(percentAmount(state.side === "buy" ? state.bal.usdc : state.bal.wbnb, state.amountPct, readSlices()), 6).replaceAll(",", "")
    : "";
}

/** Only a choice: it never opens the wallet. Clicking the chosen share again goes back to the default amount. */
function handlePickPercent(pct) {
  if (state.busy) return;
  const off = state.amountPct === pct;
  state.amountPct = off ? null : pct;
  state.amountTouched = !off;
  applyPercent();
  applyDefaultAmount();
  updateComposerUI();
  renderGuide();
}

async function loadSchedules() {
  const wrap = $("schedules-list");
  if (!wrap) return;
  const seq = ++state.schedSeq;
  state.schedKey = scheduleEpochKey();
  state.schedFailed = false;
  try {
    const nextId = Number(
      await state.publicClient.readContract({
        address: PINNED_RELEASE.vault,
        abi: VAULT_ABI,
        functionName: "nextScheduleId",
      })
    );
    if (seq !== state.schedSeq) return;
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
    if (seq !== state.schedSeq) return;
    const handlesById = new Map(rendered.map((r) => [String(r.id), r.handles]));
    const activeCount = rendered.filter((r) => r.active).length;

    if (badge) {
      badge.textContent =
        state.lookupScheduleId != null
          ? `LOOKUP #${state.lookupScheduleId} / ${total}`
          : `${activeCount} ACTIVE / ${total} TOTAL`;
      badge.className = activeCount > 0 ? "dsp-tag tag-ok mono" : "dsp-tag tag-warn mono";
    }

    // Keep an already decrypted escrow line across live re-renders while its handles and viewer are unchanged
    const shownEscrow = [...wrap.querySelectorAll("[data-sched-dec-slot]:not(.hidden)")].map((s) => ({
      id: s.dataset.schedDecSlot,
      key: s.dataset.escrowKey,
      text: s.textContent,
    }));
    wrap.innerHTML = rendered.map((r) => r.html).join("");
    for (const s of shownEscrow) {
      const slot = wrap.querySelector(`[data-sched-dec-slot="${s.id}"]`);
      if (!slot || s.key !== escrowKey(handlesById.get(s.id))) continue;
      slot.textContent = s.text;
      slot.dataset.escrowKey = s.key;
      slot.classList.remove("hidden");
    }

    // Owner-authorized schedule escrow decrypt (closes Web L-05)
    wrap.querySelectorAll("[data-decrypt-sched-id]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!canWriteOnChain()) return;
        const sid = btn.dataset.decryptSchedId;
        const h = handlesById.get(sid);
        if (!h) return;
        const acct = state.account;
        const acctGen = state.accountGen;
        setBusy(true);
        try {
          const sdk = await getZamaSdk();
          await ensurePermit(sdk);
          setBanner(`Decrypting Schedule #${sid} slice & remaining escrow via Zama KMS…`, "info", acctGen);
          const items = [
            { encryptedValue: h.sliceBuyUsdc, contractAddress: PINNED_RELEASE.vault },
            { encryptedValue: h.sliceSellWbnb, contractAddress: PINNED_RELEASE.vault },
            { encryptedValue: h.remainingBuyUsdc, contractAddress: PINNED_RELEASE.vault },
            { encryptedValue: h.remainingSellWbnb, contractAddress: PINNED_RELEASE.vault },
          ];
          const vals = await sdk.decryption.decryptValues(items);
          if (acctGen !== state.accountGen || !eqAddr(state.account, acct)) return;
          const slot = wrap.querySelector(`[data-sched-dec-slot="${sid}"]`);
          if (slot) {
            slot.textContent = `Slice: ${fmtE6(BigInt(vals[h.sliceBuyUsdc]), 2)} cUSDC / ${fmtE6(
              BigInt(vals[h.sliceSellWbnb]),
              4
            )} cWBNB · Remaining Escrow: ${fmtE6(BigInt(vals[h.remainingBuyUsdc]), 2)} cUSDC / ${fmtE6(
              BigInt(vals[h.remainingSellWbnb]),
              4
            )} cWBNB`;
            slot.dataset.escrowKey = escrowKey(h);
            slot.classList.remove("hidden");
          }
          setBanner(`Schedule #${sid} credited escrow decrypted via live Zama KMS.`, "ok", acctGen);
        } catch (err) {
          reportError("Schedule decrypt failed", err, acctGen);
        } finally {
          setBusy(false);
        }
      });
    });

    wrap.querySelectorAll("[data-drip-id]").forEach((btn) => {
      btn.addEventListener("click", () => executeSlice(btn.dataset.dripId, btn.dataset.own !== undefined));
    });

    wrap.querySelectorAll("[data-cancel-id]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!canWriteOnChain()) return;
        const acct = state.account;
        const acctGen = state.accountGen;
        setBusy(true);
        try {
          const rec = await sendTx(
            `cancel schedule #${btn.dataset.cancelId}`,
            {
              address: PINNED_RELEASE.vault,
              abi: VAULT_ABI,
              functionName: "cancelSchedule",
              args: [BigInt(btn.dataset.cancelId)],
            },
            acct,
            acctGen
          );
          setBanner(["TWAP schedule cancelled & remaining encrypted balance refunded (", { tx: rec.transactionHash }, ")."], "ok", acctGen);
          await loadSchedules();
        } catch (err) {
          reportError("Cancel failed", err, acctGen);
        } finally {
          setBusy(false);
        }
      });
    });
  } catch (err) {
    if (seq !== state.schedSeq) return;
    state.schedFailed = true;
    wrap.textContent = "";
    const empty = document.createElement("div");
    empty.className = "sched-empty mono";
    empty.textContent = `Could not load schedules: ${err?.message || "RPC error"}`;
    wrap.appendChild(empty);
  }
}

/**
 * Authenticates the deployment manifest against the independently compiled `PINNED_RELEASE`
 * anchor and verifies the full on-chain contract dependency graph (including wrapper underlyings
 * and Chainlink feed) at a single pinned block before enabling any write or operator approval (closes Web H-01).
 */
async function verifyOnChainWiring() {
  const badge = $("wiring-verified-badge");
  const d = state.deploy;
  if (!d || Number(d.chainId) !== PINNED_RELEASE.chainId) {
    state.wiringVerified = false;
    if (badge) {
      badge.textContent = "MANIFEST INVALID";
      badge.className = "dsp-tag tag-warn mono";
    }
    syncWalletActionStates();
    return false;
  }

  const pinnedKeys = ["vault", "reserve", "oracle", "cUSDC", "cWBNB", "usdcMock", "wbnbMock", "chainlinkBnbUsd"];
  const matchesPinned = pinnedKeys.every((k) => isNonZeroAddress(d[k]) && eqAddr(d[k], PINNED_RELEASE[k]));
  if (!matchesPinned) {
    state.wiringVerified = false;
    if (badge) {
      badge.textContent = "MANIFEST MISMATCH VS PINNED v2.1 — WRITES LOCKED";
      badge.className = "dsp-tag tag-warn mono";
    }
    syncWalletActionStates();
    return false;
  }

  try {
    const [rpcChainId, blk] = await Promise.all([
      state.publicClient.getChainId(),
      state.publicClient.getBlockNumber(),
    ]);
    if (rpcChainId !== PINNED_RELEASE.chainId) throw new Error(`RPC chainId ${rpcChainId} != 97`);

    const [vUsdc, vWbnb, vOracle, vReserve, rVault, cUsdcUnd, cWbnbUnd, oFeed, vOwner, rOwner] = await Promise.all([
      state.publicClient.readContract({ address: PINNED_RELEASE.vault, abi: VAULT_ABI, functionName: "cUSDC", blockNumber: blk }),
      state.publicClient.readContract({ address: PINNED_RELEASE.vault, abi: VAULT_ABI, functionName: "cWBNB", blockNumber: blk }),
      state.publicClient.readContract({ address: PINNED_RELEASE.vault, abi: VAULT_ABI, functionName: "oracle", blockNumber: blk }),
      state.publicClient.readContract({ address: PINNED_RELEASE.vault, abi: VAULT_ABI, functionName: "reserve", blockNumber: blk }),
      state.publicClient.readContract({ address: PINNED_RELEASE.reserve, abi: RESERVE_ABI, functionName: "vault", blockNumber: blk }),
      state.publicClient.readContract({ address: PINNED_RELEASE.cUSDC, abi: WRAPPER_ABI, functionName: "underlying", blockNumber: blk }),
      state.publicClient.readContract({ address: PINNED_RELEASE.cWBNB, abi: WRAPPER_ABI, functionName: "underlying", blockNumber: blk }),
      state.publicClient.readContract({ address: PINNED_RELEASE.oracle, abi: ORACLE_ABI, functionName: "feed", blockNumber: blk }),
      state.publicClient.readContract({ address: PINNED_RELEASE.vault, abi: VAULT_ABI, functionName: "owner", blockNumber: blk }),
      state.publicClient.readContract({ address: PINNED_RELEASE.reserve, abi: RESERVE_ABI, functionName: "owner", blockNumber: blk }),
    ]);

    const ok =
      eqAddr(vUsdc, PINNED_RELEASE.cUSDC) &&
      eqAddr(vWbnb, PINNED_RELEASE.cWBNB) &&
      eqAddr(vOracle, PINNED_RELEASE.oracle) &&
      eqAddr(vReserve, PINNED_RELEASE.reserve) &&
      eqAddr(rVault, PINNED_RELEASE.vault) &&
      eqAddr(cUsdcUnd, PINNED_RELEASE.usdcMock) &&
      eqAddr(cWbnbUnd, PINNED_RELEASE.wbnbMock) &&
      eqAddr(oFeed, PINNED_RELEASE.chainlinkBnbUsd);

    state.wiringVerified = ok;
    state.wiringVerifiedBlock = ok ? blk : 0n;
    state.vaultOwner = vOwner;
    state.reserveOwner = rOwner;

    const ownerless = eqAddr(vOwner, ZERO_ADDRESS) && eqAddr(rOwner, ZERO_ADDRESS);
    if (badge) {
      // Report ONLY what was verified on-chain (never hardcode external Sourcify status — closes Web L-07)
      badge.textContent = ok
        ? ownerless
          ? `PINNED v2.1 WIRING VERIFIED (BLK #${blk}) · OWNERLESS`
          : `PINNED v2.1 WIRING VERIFIED (BLK #${blk})`
        : "ON-CHAIN WIRING MISMATCH — WRITES LOCKED";
      badge.className = ok ? "dsp-tag tag-ok mono" : "dsp-tag tag-warn mono";
    }
    syncWalletActionStates();
    return ok;
  } catch {
    state.wiringVerified = false;
    state.wiringVerifiedBlock = 0n;
    if (badge) {
      badge.textContent = "ON-CHAIN WIRING CHECK FAILED — RETRY VIA REFRESH";
      badge.className = "dsp-tag tag-warn mono";
    }
    syncWalletActionStates();
    return false;
  }
}

async function refreshChainState() {
  try {
    // Fetch complete chain & active-epoch snapshot BEFORE committing any state fields (closes Web L-01, L-09)
    const [latestBlock, oracleTry, currId, availUsdc, availWbnb] = await Promise.all([
      state.publicClient.getBlock(),
      state.publicClient.readContract({
        address: PINNED_RELEASE.oracle,
        abi: ORACLE_ABI,
        functionName: "tryGetPriceE6",
      }),
      state.publicClient.readContract({
        address: PINNED_RELEASE.vault,
        abi: VAULT_ABI,
        functionName: "currentEpochId",
      }),
      state.publicClient.readContract({
        address: PINNED_RELEASE.reserve,
        abi: RESERVE_ABI,
        functionName: "availableUsdc",
      }),
      state.publicClient.readContract({
        address: PINNED_RELEASE.reserve,
        abi: RESERVE_ABI,
        functionName: "availableWbnb",
      }),
    ]);

    const [currSummary, currThresholds] = await Promise.all([
      state.publicClient.readContract({
        address: PINNED_RELEASE.vault,
        abi: VAULT_ABI,
        functionName: "getEpochSummary",
        args: [currId],
      }),
      state.publicClient.readContract({
        address: PINNED_RELEASE.vault,
        abi: VAULT_ABI,
        functionName: "getEpochThresholds",
        args: [currId],
      }),
    ]);

    const isLive = Boolean(oracleTry[0]);
    const priceE6 = isLive ? BigInt(oracleTry[1]) : 0n;
    const updatedAt = Number(oracleTry[2]);

    // Atomic state commit
    state.lastSyncedBlock = latestBlock.number;
    state.chainClockOffset = Number(latestBlock.timestamp) - Math.floor(Date.now() / 1000);
    state.oracleStatus = isLive ? "live" : "stale";
    state.priceE6 = priceE6;
    state.oracleUpdatedAt = updatedAt;
    state.currentEpochId = Number(currId);
    state.currentEpochClosesAt = Number(currSummary[2]);
    state.currentEpochMinQuorum = Number(currSummary[6]) || 2;
    state.minActiveBuyUsdc = BigInt(currThresholds[0]);
    state.minActiveSellWbnb = BigInt(currThresholds[1]);

    const ageMin = state.oracleUpdatedAt > 0 ? Math.max(0, Math.round((chainNowSec() - state.oracleUpdatedAt) / 60)) : null;

    $("top-price").textContent = state.oracleStatus === "live" ? `$${fmtE6(state.priceE6, 2)}` : "STALE";
    $("top-epoch").textContent = `#${state.currentEpochId}`;
    $("top-reserve").textContent = `${fmtE6(availUsdc, 0)} cUSDC · ${fmtE6(availWbnb, 1)} cWBNB`;
    if ($("top-sync-chip")) {
      $("top-sync-chip").textContent = `CHAIN 97 · BLK #${state.lastSyncedBlock.toString()}${ageMin !== null ? ` · FEED ${ageMin}m` : ""}`;
    }
    if ($("oracle-source")) {
      $("oracle-source").textContent =
        state.oracleStatus === "live"
          ? `Live Chainlink (${ageMin ?? 0}m old) within 10m close grace`
          : "Chainlink STALE (>1h) — settlement paused";
    }
    if ($("min-notional-spec")) {
      $("min-notional-spec").textContent = `≥ ${state.currentEpochMinQuorum} wallets (Ep #${state.currentEpochId}: ≥$${fmtE6(
        state.minActiveBuyUsdc,
        0
      )} cUSDC / ${fmtE6(state.minActiveSellWbnb, 2)} cWBNB cumulative)`;
    }
    if ($("analyzer-epoch-tag")) $("analyzer-epoch-tag").textContent = `EPOCH #${state.currentEpochId}`;
    if ($("col3-epoch-title")) $("col3-epoch-title").textContent = `EPOCH #${state.currentEpochId} & TWAP SCHEDULES`;
    const curBtn = $("btn-load-current");
    if (curBtn) curBtn.textContent = `CURRENT #${state.currentEpochId}`;

    applyDefaultAmount();
    updateComposerUI();
    updateCountdown();
  } catch (err) {
    // RPC error != confirmed stale oracle: expire stale quote and NEVER enable stale-oracle abort (Web L-01)
    state.oracleStatus = "rpc_error";
    state.priceE6 = 0n;
    if ($("top-price")) $("top-price").textContent = "RPC ERROR";
    if ($("oracle-source")) $("oracle-source").textContent = "RPC sync failed (oracle state unknown)";
    updateComposerUI();
    updateEpochActionButtons();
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
  renderGuide();
  if (state.schedKey !== null && state.schedKey !== scheduleEpochKey()) loadSchedules();
}

function isValidProofShape(p) {
  return Boolean(
    p &&
      typeof p === "object" &&
      p.epoch1_fullAntiphaseCow?.submitIntentTelemetry &&
      p.epoch1_fullAntiphaseCow?.claimTelemetry &&
      p.epoch1_fullAntiphaseCow?.kmsDecryption &&
      p.epoch1_fullAntiphaseCow?.txs &&
      p.epoch1_fullAntiphaseCow?.userAndAuditVerification &&
      p.epoch2_partialCowResidualReserve?.kmsDecryption &&
      p.epoch2_partialCowResidualReserve?.txs &&
      p.epoch3_sybilDecoyDefenseAbort?.kmsDecryption &&
      p.epoch3_sybilDecoyDefenseAbort?.txs
  );
}

function renderProofsAndContracts() {
  const proofEl = $("live-proof-container");
  const contractsEl = $("contracts-table-wrap");
  const hcuEl = $("hcu-table-wrap");
  const scBody = $("sc-table-body");
  const scTag = $("sc-status-tag");
  const scFooter = $("sc-footer-strip");

  // Isolate optional telemetry rendering from desk initialization & validate schema shapes (closes Web L-07)
  try {
    if (isValidProofShape(state.proof) && proofEl) {
      const p = state.proof;
      const ep1 = p.epoch1_fullAntiphaseCow;
      const ep2 = p.epoch2_partialCowResidualReserve;
      const ep3 = p.epoch3_sybilDecoyDefenseAbort;
      const matchesPinnedVault = eqAddr(p.contracts?.vault, PINNED_RELEASE.vault);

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
        scTag.textContent = !matchesPinnedVault
          ? "ARTIFACT VAULT MISMATCH"
          : allZeroParity
          ? "RECORDED · Δ 0 CLAIM PARITY"
          : "VARIANCE DETECTED";
        scTag.className = matchesPinnedVault && allZeroParity ? "dsp-tag tag-ok mono" : "dsp-tag tag-warn mono";
      }
      if (scFooter) {
        scFooter.textContent = "";
        scFooter.append(
          Object.assign(document.createElement("span"), { className: "live-dot" }),
          document.createTextNode(
            `RECORDED CHAIN 97 ARTIFACT · EPOCH #${Number(ep1.epochId)} (${p.executedAt ? String(p.executedAt).slice(0, 10) : "v2.1"})`
          )
        );
      }

      if (scBody) {
        const claimRow = Array.isArray(state.hcu)
          ? state.hcu.find((r) => typeof r?.fn === "string" && r.fn.startsWith("claim"))
          : null;
        const depthSingleStr = claimRow
          ? `${(Number(claimRow.depthHcu) / 1e6).toFixed(2)}M (${((Number(claimRow.depthHcu) / 5_000_000) * 100).toFixed(
              1
            )}% cap · single obs.)`
          : "Unavailable";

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
            <td class="${subGasDelta <= 512 ? "text-sell" : "text-buy"}">Δ ${subGasDelta} GAS</td>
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
            <td>Foundry Depth</td>
            <td colspan="3">${escHtml(depthSingleStr)}</td>
            <td class="${claimRow ? "text-sell" : "text-dim"}">${claimRow ? "≤ 5M CAP" : "N/A"}</td>
          </tr>
        `;
      }

      const ep3Tuple = `(${Boolean(ep3.kmsDecryption.quorumMet)}, ${Number(ep3.kmsDecryption.netWbnbFromReserve)}, ${Number(
        ep3.kmsDecryption.netUsdcFromReserve
      )})`;

      // Recompute refund equality directly from recorded amounts instead of trusting a boolean (Web L-07)
      let ep3RefundVerified = false;
      try {
        const expStr = ep3.refundVerification?.expectedRefundUsdcE6 ?? ep3.refundVerification?.expectedRefundUsdc;
        const decStr = ep3.refundVerification?.decryptedRefundUsdcE6 ?? ep3.refundVerification?.decryptedRefundUsdc;
        if (expStr != null && decStr != null && /^\d+$/.test(String(expStr)) && /^\d+$/.test(String(decStr))) {
          ep3RefundVerified = BigInt(expStr) > 0n && BigInt(expStr) === BigInt(decStr);
        }
      } catch {
        ep3RefundVerified = false;
      }

      const zeroReserveTouch =
        BigInt(ep1.kmsDecryption.netWbnbFromReserve || 0) === 0n &&
        BigInt(ep1.kmsDecryption.netUsdcFromReserve || 0) === 0n &&
        Number(ep1.kmsDecryption.reserveEpochsDelta) === 0;

      proofEl.innerHTML = `
        <div class="proof-cards">
          <div class="proof-card">
            <h3>Epoch #${Number(ep1.epochId)}: 100% Antiphase CoW Match</h3>
            <div class="meta-list">
              <div><span class="badge ${zeroReserveTouch ? "badge-ok" : "badge-warn"}">${
        zeroReserveTouch ? "0 Reserve Touch" : "Residual Touched"
      }</span> &middot; KMS ${(Number(ep1.kmsDecryption.latencyMs) / 1000).toFixed(1)}s</div>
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
                BigInt(ep2.kmsDecryption.netWbnbFromReserve || 0),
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
        ep3RefundVerified ? "refund handle decrypted & matched live" : "receipt recorded"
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
                <td><span class="badge ${subGasDelta <= 512 ? "badge-ok" : "badge-warn"}">Δ ${subGasDelta} gas</span></td>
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
        scBody.innerHTML = `<tr><td colspan="5" class="muted">Proof artifact unavailable or schema mismatch.</td></tr>`;
      }
      if (proofEl) {
        proofEl.innerHTML = `<p class="muted mono">Proof artifact unavailable or schema mismatch.</p>`;
      }
    }
  } catch (err) {
    console.warn("Proof render error isolated:", err);
    if (proofEl) proofEl.innerHTML = `<p class="muted mono">Proof artifact could not be rendered.</p>`;
  }

  try {
    if (Array.isArray(state.hcu) && state.hcu.every((r) => r && typeof r.fn === "string") && hcuEl) {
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
                    <td><span class="badge badge-ok">${escHtml(r.variance || "Measured")}</span></td>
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
  } catch (err) {
    console.warn("HCU render error isolated:", err);
  }

  try {
    if (contractsEl) {
      const d = PINNED_RELEASE;
      const rows = [
        [
          "AntiphaseVault (v2.1)",
          d.vault,
          "Ownerless FHE CoW Batch TWAP/DCA Vault (immutable oracle/reserve, 10m close grace, $10 floor, 24h bounded param timelock)",
          true,
        ],
        [
          "AntiphaseReserve (v2.1)",
          d.reserve,
          "Ownerless Bind-Once Residual Reserve (>=24h withdraw delay, Decrypting & Open-epoch gates)",
          true,
        ],
        [
          "AntiphasePriceOracle (v2.0)",
          d.oracle,
          "Ownerless Immutable Chainlink BNB/USD Normalizer (<=1h freshness, zero fallback)",
          true,
        ],
        ["ConfidentialWBNB (cWBNB)", d.cWBNB, "Canonical OpenZeppelin ERC7984ERC20Wrapper (6 dec, rate 1e12)", true],
        ["WBNBMock (v2.0)", d.wbnbMock, "Faucet-Only Testnet Wrapped BNB (18 dec, capped 100 WBNB/call)", true],
        ["Zama cUSDCMock (Official)", d.cUSDC, "Official Zama BSC Testnet ERC-7984 USDC Wrapper", false],
        ["Chainlink BNB/USD (Official)", d.chainlinkBnbUsd, "Live Chainlink AggregatorV3 Feed (8 decimals)", false],
      ];
      contractsEl.innerHTML = `
        <table>
          <thead>
            <tr><th>Contract (Pinned Release)</th><th>BSC Testnet Address</th><th>Role</th><th>Source Link</th></tr>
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
                    ? `<a href="${SOURCIFY_REPO_BASE}/${addr}/" target="_blank" rel="noopener noreferrer" class="badge badge-ok">Inspect on Sourcify</a>`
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
  } catch (err) {
    console.warn("Contracts render error isolated:", err);
  }
}

function wireEvents() {
  document.querySelectorAll("[data-lens]").forEach((btn) => {
    btn.addEventListener("click", () => updateSideChannelLens(btn.dataset.lens));
  });

  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => switchTab(tab.dataset.tab));
  });

  document.querySelectorAll("[data-pct]").forEach((btn) => {
    btn.addEventListener("click", () => handlePickPercent(Number(btn.dataset.pct)));
  });

  document.querySelectorAll("[data-jump-ep]").forEach((btn) => {
    btn.addEventListener("click", () => loadInspectedEpoch(Number(btn.dataset.jumpEp)));
  });

  document.querySelectorAll("[data-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (state.busy) return;
      state.mode = btn.dataset.mode;
      state.modePicked = true;
      document.querySelectorAll("[data-mode]").forEach((b) => b.classList.toggle("active", b === btn));
      applyPercent();
      updateComposerUI();
      renderGuide();
    });
  });

  document.querySelectorAll("[data-side]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (state.busy) return;
      state.side = btn.dataset.side;
      document.querySelectorAll("[data-side]").forEach((b) => b.classList.toggle("active", b === btn));
      state.amountTouched = false;
      state.amountPct = null;
      applyPercent();
      applyDefaultAmount();
      updateComposerUI();
      renderGuide();
    });
  });

  $("input-amount")?.addEventListener("input", () => {
    state.amountTouched = true;
    state.amountPct = null;
    applyPercent();
    updateComposerUI();
    renderGuide();
  });
  $("input-slices")?.addEventListener("input", () => {
    applyPercent();
    updateComposerUI();
    renderGuide();
  });

  // Clear decrypted receipt immediately when selection inputs change (closes Web M-01)
  $("receipt-epoch-id")?.addEventListener("input", () => clearReceiptOutput());
  $("receipt-trader-addr")?.addEventListener("input", () => clearReceiptOutput());

  $("btn-lookup-sched")?.addEventListener("click", async () => {
    const raw = ($("lookup-sched-id")?.value || "").trim();
    if (!/^[1-9]\d*$/.test(raw)) {
      setBanner("Enter a positive integer Schedule ID to look up.", "err", state.accountGen);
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
  $("btn-guide")?.addEventListener("click", () => guideStep().run?.());
  $("btn-show-balance")?.addEventListener("click", handleShowBalance);
  $("btn-faucet-usdc")?.addEventListener("click", handleFaucetUsdc);
  $("btn-faucet-wbnb")?.addEventListener("click", handleFaucetWbnb);
  $("btn-approve-ops")?.addEventListener("click", handleApproveOperators);
  $("btn-revoke-ops")?.addEventListener("click", handleRevokeOperators);
  $("btn-submit-intent")?.addEventListener("click", handleSubmitIntent);
  $("btn-close-epoch")?.addEventListener("click", () => handleCloseEpoch());
  $("btn-finalize-epoch")?.addEventListener("click", handleFinalizeEpoch);
  $("btn-claim-epoch")?.addEventListener("click", handleClaimEpoch);
  $("btn-abort-epoch")?.addEventListener("click", handleAbortEpoch);
  $("btn-load-epoch")?.addEventListener("click", () => {
    const raw = ($("inspect-epoch-id")?.value || "").trim();
    if (!/^[1-9]\d*$/.test(raw)) {
      setBanner("Enter an epoch number, for example 12.", "err");
      return;
    }
    loadInspectedEpoch(raw);
  });
  // Enter (or Go on a phone keyboard) does what the button next to the field does
  for (const [field, button] of [
    ["inspect-epoch-id", "btn-load-epoch"],
    ["lookup-sched-id", "btn-lookup-sched"],
    ["receipt-epoch-id", "btn-load-handles"],
    ["receipt-trader-addr", "btn-load-handles"],
  ]) {
    $(field)?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") $(button)?.click();
    });
  }
  $("btn-load-current")?.addEventListener("click", () => loadInspectedEpoch(state.currentEpochId));
  $("btn-refresh-chain")?.addEventListener("click", async () => {
    // Allow recovering from initial manifest or RPC wiring check failure via Refresh (closes Web L-03)
    const ensureWiring = async () => {
      if (!state.deploy) state.deploy = await safeFetchJson("/data/bsc-testnet.json");
      if (!state.wiringVerified) await verifyOnChainWiring();
    };
    await Promise.all([ensureWiring(), refreshChainState()]);
    await Promise.all([
      loadInspectedEpoch(state.inspectedEpochId),
      loadSchedules(),
      refreshWalletReadiness(),
      refreshGuide(),
    ]);
  });
  $("btn-load-handles")?.addEventListener("click", handleLoadReceiptHandles);
  $("btn-user-decrypt")?.addEventListener("click", handleUserDecrypt);
  $("btn-grant-audit")?.addEventListener("click", handleGrantAudit);

  if (window.ethereum) {
    window.ethereum.on("accountsChanged", async (accs) => {
      bindWalletAccount(accs?.[0] || null);
      await Promise.all([
        refreshWalletReadiness(),
        refreshGuide(),
        loadInspectedEpoch(state.inspectedEpochId, { quiet: true }),
        loadSchedules(),
      ]);
    });
    window.ethereum.on("chainChanged", async () => {
      state.accountGen += 1;
      state.zamaSdk = null;
      clearReceiptOutput();
      clearBanner();
      state.balUpdating = false;
      await readWalletChainId();
      syncWalletActionStates();
      refreshGuide();
      loadSchedules();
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
  const topbar = document.querySelector(".topbar");
  if (topbar) {
    // The guide sticks right under the header, whose height changes when it wraps and which scrolls away on phones
    const fit = () =>
      document.documentElement.style.setProperty(
        "--topbar-h",
        getComputedStyle(topbar).position === "sticky" ? `${topbar.offsetHeight}px` : "0px"
      );
    new ResizeObserver(fit).observe(topbar);
    fit();
  }

  // 1. Kick off silent wallet account restore early (local IPC ~5ms) without ever blocking initial paint
  let walletRestoredLate = false;
  const walletRestorePromise = (async () => {
    if (!window.ethereum) return false;
    try {
      const [, accs] = await Promise.all([
        readWalletChainId(),
        window.ethereum.request({ method: "eth_accounts" }),
      ]);
      if (accs?.[0]) {
        bindWalletAccount(accs[0]);
        return true;
      }
    } catch {
      // Ignore silent account restore errors
    }
    return false;
  })();

  // 2. Fetch manifest + proofs AND live chain telemetry in parallel immediately.
  //    Read-only telemetry targets compiled PINNED_RELEASE; all writes stay locked until verifyOnChainWiring() succeeds.
  const deployPromise = safeFetchJson("/data/bsc-testnet.json").then((depRes) => {
    state.deploy = depRes;
    return depRes;
  });

  const artifactsPromise = Promise.all([
    deployPromise,
    safeFetchJson("/data/bsc-testnet-e2e-proof.json"),
    safeFetchJson("/data/hcu-telemetry.json"),
  ]).then(([, proofRes, hcuRes]) => {
    state.proof = proofRes;
    state.hcu = hcuRes;
    updateSideChannelLens("buy");
    renderProofsAndContracts();
  });

  const rpcReady = pickRpc();
  const wiringPromise = Promise.all([deployPromise, rpcReady]).then(() => verifyOnChainWiring());

  let schedulesSawVerified = false;
  const telemetryPromise = (async () => {
    await rpcReady;
    await refreshChainState();
    // Wait briefly for silent wallet restore so first epoch/schedule read already includes user position
    const restoredInTime = await Promise.race([
      walletRestorePromise,
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 400)),
    ]);
    if (restoredInTime === "timeout") walletRestoredLate = true;
    schedulesSawVerified = state.wiringVerified;
    const followups = [loadSchedules()];
    if (state.currentEpochId > 0) {
      followups.unshift(loadInspectedEpoch(state.currentEpochId));
    }
    await Promise.all(followups);
  })();

  await Promise.all([wiringPromise, telemetryPromise, artifactsPromise]);

  setInterval(updateCountdown, 1000);
  setInterval(async () => {
    const t0 = Date.now();
    await refreshChainState();
    if (Date.now() - t0 > 3_000) await pickRpc(); // the current endpoint has started to time out
    if (state.busy) return;
    if (state.account) refreshGuide();
    if (!state.inspectedLoading) await loadInspectedEpoch(state.inspectedEpochId, { quiet: true });
    if (state.schedFailed) await loadSchedules();
  }, 15_000);

  const hasAccount = await walletRestorePromise;
  // Check state.account, not hasAccount: CONNECT may have been clicked before the wiring check finished, and its
  // readiness text and schedule buttons were then rendered as locked
  if (state.account) {
    const accountArrivedLate = walletRestoredLate || !hasAccount;
    const tasks = [refreshWalletReadiness(), refreshGuide()];
    if (accountArrivedLate) tasks.push(loadInspectedEpoch(state.inspectedEpochId, { quiet: true }));
    if (accountArrivedLate || (state.wiringVerified && !schedulesSawVerified)) tasks.push(loadSchedules());
    await Promise.all(tasks);
  }
}

bootstrap();
