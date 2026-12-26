/**
 * Antiphase Interference Oscilloscope
 * Renders two opposing encrypted TWAP waves (+BUY amber, -SELL teal) and their
 * resulting public on-chain residual (platinum). When BUY == SELL, destructive
 * interference flattens the public footprint cleanly to 0.00.
 */
export function initOscilloscope() {
  const canvas = document.getElementById("wave-canvas");
  if (!canvas) return null;
  const ctx = canvas.getContext("2d");

  const buySlider = document.getElementById("sim-buy");
  const sellSlider = document.getElementById("sim-sell");
  const buyValEl = document.getElementById("sim-buy-val");
  const sellValEl = document.getElementById("sim-sell-val");
  const matchPctEl = document.getElementById("scope-match-pct");
  const netBadgeEl = document.getElementById("scope-net-badge");
  const cmpPublicEl = document.getElementById("cmp-public");
  const cmpAntiEl = document.getElementById("cmp-anti");
  const presetBtns = Array.from(document.querySelectorAll("[data-preset]"));

  const state = {
    buyUsd: 1000,
    sellUsd: 1000,
    displayBuy: 1000,
    displaySell: 1000,
    sybilMode: false,
    phase: 0,
  };

  function fmtUsd(v) {
    return "$" + Number(v).toLocaleString("en-US", { maximumFractionDigits: 0 });
  }

  function updateReadouts() {
    const buy = state.buyUsd;
    const sell = state.sellUsd;
    buyValEl.textContent = fmtUsd(buy);
    sellValEl.textContent = fmtUsd(sell);

    if (state.sybilMode) {
      matchPctEl.textContent = "Encrypted quorum = 1/2 (Sybil decoys ignored)";
      netBadgeEl.textContent = "MASKED PUBLIC OUTPUT: (false, $0.00)";
      netBadgeEl.style.color = "#df6d59";
      cmpPublicEl.textContent = `${fmtUsd(buy)} single order exposed to front-runners`;
      cmpAntiEl.textContent = "Masked to $0.00 · Epoch aborted & 100% refunded privately";
      return;
    }

    const gross = buy + sell;
    const matched = Math.min(buy, sell);
    const cowVolume = matched * 2;
    const net = Math.abs(buy - sell);
    const matchPct = gross > 0 ? (cowVolume / gross) * 100 : 100;
    const dir = buy > sell ? "NET BUY" : sell > buy ? "NET SELL" : "FLAT";

    matchPctEl.textContent = `${matchPct.toFixed(1)}% cancelled in Antiphase FHE`;
    netBadgeEl.textContent =
      net === 0
        ? "PUBLIC RESIDUAL: $0.00 (0 RESERVE TOUCH)"
        : `PUBLIC RESIDUAL: ${dir} ${fmtUsd(net)}`;
    netBadgeEl.style.color = net === 0 ? "#3ec9a7" : "#f0f2ee";

    // Illustrative 70 bps combined sandwich + AMM price impact vs 0 bps CoW matched portion
    const estPublicLoss = gross * 0.007;
    const estAntiLoss = net * 0.0015;
    cmpPublicEl.textContent = `${fmtUsd(gross)} exposed · ~$${estPublicLoss.toFixed(2)} MEV + slippage`;
    cmpAntiEl.textContent =
      net === 0
        ? "$0 residual leaked · 0% CoW impact · 0 Reserve touch"
        : `Only ${fmtUsd(net)} hits Reserve · ${fmtUsd(cowVolume)} matched at 0% slippage`;
  }

  function applyPreset(name) {
    presetBtns.forEach((b) => b.classList.toggle("active", b.dataset.preset === name));
    state.sybilMode = false;
    if (name === "cow100") {
      state.buyUsd = 1000;
      state.sellUsd = 1000;
    } else if (name === "partial") {
      state.buyUsd = 2500;
      state.sellUsd = 1000;
    } else if (name === "sybil") {
      state.buyUsd = 1500;
      state.sellUsd = 0;
      state.sybilMode = true;
    }
    buySlider.value = String(state.buyUsd);
    sellSlider.value = String(state.sellUsd);
    updateReadouts();
  }

  buySlider.addEventListener("input", () => {
    state.sybilMode = false;
    presetBtns.forEach((b) => b.classList.remove("active"));
    state.buyUsd = Number(buySlider.value);
    updateReadouts();
  });

  sellSlider.addEventListener("input", () => {
    state.sybilMode = false;
    presetBtns.forEach((b) => b.classList.remove("active"));
    state.sellUsd = Number(sellSlider.value);
    updateReadouts();
  });

  presetBtns.forEach((btn) => {
    btn.addEventListener("click", () => applyPreset(btn.dataset.preset));
  });

  function resize() {
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(300, Math.floor(rect.width));
    const h = 205;
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr;
      canvas.height = h * dpr;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { w, h };
  }

  function drawWave(w, midY, amp, freq, phaseOffset, strokeStyle, lineWidth, dashed) {
    ctx.save();
    ctx.beginPath();
    if (dashed) ctx.setLineDash([5, 5]);
    ctx.strokeStyle = strokeStyle;
    ctx.lineWidth = lineWidth;

    const steps = 160;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const x = t * w;
      // Smooth Hann window envelope at edges so wave terminates cleanly on axis
      const env = Math.sin(t * Math.PI);
      const envSmooth = Math.pow(env, 0.55);
      const y = midY - Math.sin(t * Math.PI * 2 * freq + state.phase + phaseOffset) * amp * envSmooth;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  function render() {
    const { w, h } = resize();
    const midY = h / 2;

    // Smooth interpolation
    state.displayBuy += (state.buyUsd - state.displayBuy) * 0.14;
    state.displaySell += (state.sellUsd - state.displaySell) * 0.14;
    state.phase += 0.028;

    ctx.clearRect(0, 0, w, h);

    // Subtle oscilloscope calibration axis (minimal ticks, no noisy grid)
    ctx.strokeStyle = "rgba(255, 255, 255, 0.09)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(w, midY);
    ctx.stroke();

    const tickStep = w / 12;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.06)";
    for (let i = 1; i < 12; i++) {
      const x = i * tickStep;
      ctx.beginPath();
      ctx.moveTo(x, midY - 4);
      ctx.lineTo(x, midY + 4);
      ctx.stroke();
    }

    const maxAmp = h * 0.4;
    const scaleAmp = (v) => (v <= 0 ? 0 : Math.pow(Math.min(v, 5000) / 5000, 0.55) * maxAmp);
    const buyAmp = scaleAmp(state.displayBuy);
    const sellAmp = scaleAmp(state.displaySell);
    const rawDiff = state.displayBuy - state.displaySell;
    const netAmp = state.sybilMode
      ? 0
      : rawDiff === 0
      ? 0
      : Math.sign(rawDiff) * scaleAmp(Math.abs(rawDiff));

    // BUY wave (+phase, amber dashed)
    if (buyAmp > 0.5) {
      drawWave(w, midY, buyAmp, 2.2, 0, "rgba(226, 169, 59, 0.85)", 1.6, true);
    }

    // SELL wave (180 deg inverted antiphase, teal dashed)
    if (sellAmp > 0.5) {
      drawWave(w, midY, sellAmp, 2.2, Math.PI, "rgba(62, 201, 167, 0.85)", 1.6, true);
    }

    // Resulting PUBLIC ON-CHAIN NET WAVE (solid platinum, flatlines to 0 on match or Sybil block!)
    const netColor = Math.abs(netAmp) < 1.2 ? "#3ec9a7" : "#eef1f4";
    drawWave(w, midY, netAmp, 2.2, 0, netColor, 2.5, false);

    requestAnimationFrame(render);
  }

  updateReadouts();
  requestAnimationFrame(render);

  return { applyPreset };
}
