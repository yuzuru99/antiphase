# Judges' 3-Minute Verification Guide — Antiphase v2.1

Everything below is **live on BNB Smart Chain Testnet (Chain ID 97)**, verified **5/5 `exact_match` on Sourcify**, **ownerless/immutable** (`owner() == 0x0` on `AntiphaseVault`, `AntiphaseReserve`, and `AntiphasePriceOracle`), and reproducible locally with `forge test -vv` (**24/24 tests + 128 fuzz runs**).

> **Ownerless Testnet Design Note:** Renouncing ownership permanently freezes the live testnet parameters (`epochDuration = 90s`, `minActiveQuorum = 2`, `$10 / 0.02 cWBNB` anti-dust floor) and permanently disables `executeWithdrawReserve` — the seeded mock testnet reserve can only ever settle epochs, with no admin escape hatch (`seedLiquidity` remains permissionless). The `10-minute` `MAX_CLOSE_GRACE` window is an intentional liveness tradeoff for permissionless closing.

---

## 1. Zero-Wallet Live Verification (60 Seconds)

1. Open the live web desk: **`https://antiphase.cloud.run`** (no wallet needed).
2. Confirm the top telemetry bar reads live BSC Testnet state directly from on-chain RPC:
   - Live **Chainlink `BNB/USD`** price from the ownerless, immutable `AntiphasePriceOracle` (`0x5BCE5ecf370e581D328A5189EdE0Cde8C8c06016`, `<= 1h` freshness, zero fallback)
   - Live active **Epoch ID**, strict `closesAt` countdown, **Reserve** inventory, and last synced block number
3. Interact with the **Antiphase Signal Analyzer** (local visual simulation illustrating how opposing encrypted BUY/SELL waves cancel to `0.00` public residual; the `70 bps` public AMM MEV figure is an illustrative model, not an empirical on-chain measurement).
4. Click **`Proofs`** to inspect recorded live v2.1 BSC Testnet transactions, measured gas/log deltas across BUY/SELL/DECOY, and Foundry HCU headroom (`45.8%` max depth vs `5M` Chain 97 cap).
5. Click **`Contracts`** to confirm automatic block-pinned on-chain wiring verification against the compiled release anchor (`PINNED_RELEASE`) and direct **Sourcify** + **BscScan Testnet** links for all 5 deployed contracts.

---

## 2. Live BSC Testnet Multi-Wallet Proofs (v2.1 · Executed Dec 27, 2026)

- **Pinned Release Wiring Verified At Block:** `#150846988` (`vaultOwner = 0x0`, `reserveOwner = 0x0`).
- **Oracle Snapshot:** Chainlink `BNB/USD` = **`$466.066212`** (`466,066,212` micro-USD, `isChainlinkLive = true`).
- **Note on Scope & Units:** All token amounts use 6-decimal ERC-7984 units (`1.000000` token = `1,000,000` micro-units). Identical log counts and claim gas demonstrate constant-path contract execution for initialized accounts; they do not by themselves guarantee zero metadata leakage across wallet addresses or external RPC timing.

### Epoch #4 — 100% Antiphase CoW Cancellation + Constant-Path On-Chain Proof
- **Alice BUY (`466.066212 cUSDC` / `466,066,212` micro-cUSDC):** [`0x0d0261bc…2676cc1e`](https://testnet.bscscan.com/tx/0x0d0261bcab88f04ecb9cec3dce9ff1071b0e5a3c42ee5eed0e23d59e2676cc1e) — `1,568,334 gas`, `55 logs`
- **Bob SELL (`1.000000 cWBNB` / `1,000,000` micro-cWBNB):** [`0x624d588d…17b18035`](https://testnet.bscscan.com/tx/0x624d588deaa552a2c9f39075f0336732869a1cb4b7a1d6e1b882152017b18035) — `1,568,250 gas`, `55 logs`
- **Charlie DECOY (`0, 0`):** [`0x9b0bedb3…815add5`](https://testnet.bscscan.com/tx/0x9b0bedb3852abbff290d09d9014cfc6cbd9793552b099d92e25d6724a815add5) — `1,568,310 gas`, `55 logs` *(Δ `0` logs; `84` gas ZKPoK calldata-byte spread)*
- **`closeEpoch(4)`:** [`0x83b20947…ee49d725`](https://testnet.bscscan.com/tx/0x83b209473f00791aed9010fe9ac0aa15d9bdd3ec04e6a6824aaec428ee49d725) (`submissionCount == 3`, exact clearing price `$466.066212`)
- **Live Zama KMS Public Decrypt (`18.00s`):** `(quorumMet = true, netWbnb = 0, netUsdc = 0)`
- **`finalizeEpoch(4)` (Block `#150847335`):** [`0xec65d504…0d180039`](https://testnet.bscscan.com/tx/0xec65d50409340f77bcc09405fb43ab36ce255a674a971281ccb55c860d180039) — **`reserveUsdcPaid = 0`, `reserveWbnbPaid = 0` (0 Reserve touch)**
- **Constant-Path Claims (EXACT `0` gas diff & `0` log-count diff across BUY, SELL, DECOY):**
  - Alice (`BUY`): [`0x181068de…85e7f18a`](https://testnet.bscscan.com/tx/0x181068dec8ba43560386c19ad17af5ffe75d56076b203f1caf01a67085e7f18a) — **`851,936 gas`, `35 logs`**
  - Bob (`SELL`): [`0x0961a915…5a6ebf18`](https://testnet.bscscan.com/tx/0x0961a9154f256fa5c5645456d4aa6d26b8cf131fbb8616c81bbe575f5a6ebf18) — **`851,936 gas`, `35 logs`**
  - Charlie (`DECOY`): [`0xa4914404…e2beb22c`](https://testnet.bscscan.com/tx/0xa491440454df5fa015c3b9630df21a30f282dc7df31d53c49dd55956e2beb22c) — **`851,936 gas`, `35 logs`**
- **Live EIP-712 User Decrypt & Versioned Audit ACL:**
  - Positive control: Alice decrypted exact handles (`466.066212 cUSDC` input → `1.000000 cWBNB` claimed receipt).
  - Negative control: Unauthorized Auditor strictly rejected by live Zama KMS entitlement check (`Account 0x0989…CC52 is not entitled to decrypt encrypted value …`).
  - Alice called `grantAuditAccess(4, auditor)`: [`0x364cb710…261d58bf`](https://testnet.bscscan.com/tx/0x364cb7109d2ca8f87b0bed8e13114539be17ce1b9cd9e3294a9b241b261d58bf) → `isAuditAccessCurrent` flipped `false → true`, and Auditor decrypted the exact handles (`466.066212 cUSDC` / `1.000000 cWBNB`) while remaining locked out of wallet balances & other epochs.

### Epoch #6 — Partial CoW + Exact Residual Reserve Settlement
- Alice BUY `932.132424 cUSDC` (`2.0` BNB eq) + Bob SELL `0.500000 cWBNB` → `0.500000 cWBNB` cancelled internally, ONLY the exact **`1.500000 cWBNB`** (`1,500,000` micro-cWBNB) net residual decrypted by live Zama KMS (`15.67s`) and filled by `AntiphaseReserve`:
  - `closeEpoch(6)`: [`0xa0b1cae1…da185863`](https://testnet.bscscan.com/tx/0xa0b1cae1b8f3c590ce513c62c66c325b2438ba9a52be4fa5f6266de7da185863)
  - `finalizeEpoch(6)` (Block `#150847752`): [`0x11e30dee…71d7accc`](https://testnet.bscscan.com/tx/0x11e30dee007e146c9432ee3408a04cec86916669c584b64f7300258c71d7accc)
  - Claims (both decrypted & exact-matched via Zama KMS: Alice `2.000000 cWBNB`, Bob `233.033106 cUSDC`): [`0x613b560e…84cf5d06`](https://testnet.bscscan.com/tx/0x613b560e703578790fd6f730369bfb35bdbc67a2b7acec2fc67fae0b84cf5d06) · [`0xe79c58da…94a522a6`](https://testnet.bscscan.com/tx/0xe79c58da67d9364de560b4aa8bf2a4bb416ef48a95b91ab20e812e7394a522a6)

### Epoch #8 — Live Dust Sybil (`0.000001 cUSDC`) Defense + Verified 100% Refund
- Alice BUY (`466.066212 cUSDC`) + DustSybil (`0.000001 cUSDC` / `1` micro-cUSDC — below the on-chain `$10.00` active floor) → public `submissionCount == 2`, but encrypted thresholded `activeOrderCount == 1 < 2`:
  - `closeEpoch(8)`: [`0xf4f74d11…ef6b4f74`](https://testnet.bscscan.com/tx/0xf4f74d11c45c007c421188915df7b0384648973a7bc498b9dc748780ef6b4f74)
  - Live Zama KMS Public Decrypt (`13.45s`): **`(quorumMet = false, netWbnb = 0, netUsdc = 0)`** — net imbalance stays masked to `0` (`quorumMet = false` is publicly disclosed in the 3-tuple).
  - `finalizeEpoch(8)` (Block `#150848163`): [`0x622dbab7…db6b15c6`](https://testnet.bscscan.com/tx/0x622dbab71f1515a7e3b186cd4d4317a1b498ffbb1fb1d7fc1828b6f8db6b15c6)
  - Refund Claims (both Alice and Charlie claimed cleanly): [`0xbf2d6fb5…ac057edc`](https://testnet.bscscan.com/tx/0xbf2d6fb55a986267d345f3dec6c2fe72dd5ed7c3d0b581491d118626ac057edc) · [`0xc8aa358e…0752894c`](https://testnet.bscscan.com/tx/0xc8aa358e03abe143d3177bbee32c16cfffee00c39177f98a525047fa0752894c) — Alice's claimed output handle decrypted live via Zama KMS to exactly **`466.066212 cUSDC`** (`466,066,212` micro-cUSDC; full JSON in [`deployments/bsc-testnet-e2e-proof.json`](./deployments/bsc-testnet-e2e-proof.json)).

### Historical Creation of 16-Epoch Opposing Encrypted TWAP Schedules (Starting Epoch #10)
*(Live remaining slice availability can be inspected directly on-chain in the desk's TWAP panel.)*
- **Schedule #1 (16-Epoch BUY TWAP, `0.5` BNB eq / slice, owner `0x19b0…4062`):** [`0x8c069a34…5d46944`](https://testnet.bscscan.com/tx/0x8c069a34c8938051f5d16909ecb669c7edc02c3d5d28f345bce2ba3ab5d46944) · Slice 1 dripped into Epoch #10: [`0x35a5890a…2017976`](https://testnet.bscscan.com/tx/0x35a5890af2a7617cad71d4208250be82194b7980afb24daaf5701c1102017976)
- **Schedule #2 (16-Epoch SELL TWAP, `0.5` cWBNB / slice, owner `0x2354…7890`):** [`0x1f1ae142…efec67459`](https://testnet.bscscan.com/tx/0x1f1ae142444ee68f2f4ce420fe3d3694ff7d0d8d2d10278ac70a947efec67459)

---

## 3. Interactive Testnet Walkthrough with MetaMask / Rabby (2 Minutes)

> **Shortest path:** the strip at the top of the Desk always shows the next step as one button (get test tokens, approve, show your balance, order, execute a counter slice, close, finalize, collect or take a refund). Clicking only that button completes the whole flow below.

1. Connect a wallet on **BSC Testnet (Chain ID 97)** (the desk verifies pinned v2.1 contract addresses, wrapper `underlying()`, Chainlink `feed()`, and immutable wiring at a single block before enabling writes; `REVOKE OP` remains active independently).
2. Complete the 3 setup steps in **Testnet ERC-7984 Readiness**:
   - `1. MINT 2,000 cUSDC` (sets exact 2,000 USDCMock allowance before wrapping into Zama's `cUSDCMock`)
   - `2. MINT 5 cWBNB` (sets exact 5 WBNBMock allowance before wrapping into `ConfidentialWBNB`)
   - `3. APPROVE 30D OP` (30-day bounded operator approval for the pinned Vault, revocable anytime with `REVOKE OP`)
3. If the current 90-second epoch window has elapsed, click **`OPEN NEW EPOCH`** (it closes the old one) to rotate cleanly into a fresh 90-second open epoch (epochs closed more than `10 minutes` past `closesAt` auto-abort cleanly for 100% refunds).
4. Submit a `BUY` (`>= $10` cumulative for active quorum), `SELL` (`>= 0.02 cWBNB` cumulative), or `DECOY (0, 0)` slice — both browser balance preflight and on-chain execution are side-independent. Browser encryption takes roughly `20-35s` plus wallet prompts, so start right after the new epoch opens.
5. **Testing alone? Get an exact 100% internal cross:** choose `BUY`, keep the default amount (it tracks `0.5` BNB at the live price), submit, then click `EXECUTE SLICE` on **Schedule `#2`** or **`#5`** (each `SELL 0.5 cWBNB` per slice) before the 90s timer ends. This satisfies `k >= 2`, and both net residual fields read `0.000000` (the Reserve is not touched) as long as the Chainlink price does not move before close. The `25% / 50% / 75% / MAX` buttons only choose a share of your own balance and never open the wallet; the exact amount is worked out from your decrypted balance, and the Reserve fills the difference. Schedule `#1` is also a `BUY`, so pairing it with your `BUY` meets quorum but is filled by the Reserve instead of crossing.
6. After the 90s deadline (within the 10m close grace) click `1. CLOSE EPOCH`, `2. FINALIZE KMS`, and `3. CLAIM / REFUND`. If you missed the window and were the only active wallet, the epoch aborts and `3. CLAIM / REFUND` returns 100% of your order.
7. Open **`Audit`** to sign an EIP-712 permit and decrypt your private receipt, verify `AUDITOR ACL: CURRENT`, or grant/refresh scoped single-epoch access to a non-zero auditor address.

---

## 4. Local Foundry FHEVM Test Suite Verification (30 Seconds)

```bash
npm install --legacy-peer-deps
forge test -vv
```

All **24/24 test functions** pass (including **128/128 solvency fuzz runs**, bounded `epochDuration`/`minActiveQuorum` + 24h timelock, `10m` `MAX_CLOSE_GRACE` auto-abort, on-chain `$10` floor enforcement, Reserve open-epoch + decrypting withdraw gates, `isAuditAccessCurrent` version tracking, ownership renunciation immutability, stale-oracle abort, dust Sybil rejection, 64-bit schedule overflow clamping, and HCU headroom checks).
