/**
 * Antiphase Interference Oscilloscope v2
 * Renders two opposing encrypted TWAP waves (+BUY gold 0 deg, -SELL emerald 180 deg)
 * with translucent phase envelopes, interference cancellation markers, and the crisp
 * white/green public on-chain residual line.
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
      netBadgeEl.style.color = "#e26d5a";
      cmpPublicEl.textContent = `${fmtUsd(buy)} single order exposed to front-runners`;
      cmpAntiEl.textContent = "Masked to $0.00 · Aborted & 100% refunded privately";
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
    netBadgeEl.style.color = net === 0 ? "#34d399" : "#f5f6f2";

    const estPublicLoss = gross * 0.007;
    cmpPublicEl.textContent = `${fmtUsd(gross)} exposed · ~$${estPublicLoss.toFixed(2)} MEV + slippage`;
    cmpAntiEl.textContent =
      net === 0
        ? "$0 leaked · 0% CoW impact · 0 Reserve touch"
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
    const h = 220;
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr;
      canvas.height = h * dpr;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { w, h };
  }

  function sampleWave(t, midY, amp, freq, phaseOffset) {
    const env = Math.pow(Math.sin(t * Math.PI), 0.55);
    return midY - Math.sin(t * Math.PI * 2 * freq + state.phase + phaseOffset) * amp * env;
  }

  function drawRibbonWave(w, midY, amp, freq, phaseOffset, strokeStyle, fillStyle, lineWidth, dashed) {
    const steps = 160;
    ctx.save();

    if (fillStyle) {
      ctx.beginPath();
      ctx.moveTo(0, midY);
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        ctx.lineTo(t * w, sampleWave(t, midY, amp, freq, phaseOffset));
      }
      ctx.lineTo(w, midY);
      ctx.closePath();
      ctx.fillStyle = fillStyle;
      ctx.fill();
    }

    ctx.beginPath();
    if (dashed) ctx.setLineDash([6, 5]);
    ctx.strokeStyle = strokeStyle;
    ctx.lineWidth = lineWidth;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const x = t * w;
      const y = sampleWave(t, midY, amp, freq, phaseOffset);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  function render() {
    const { w, h } = resize();
    const midY = h / 2;

    state.displayBuy += (state.buyUsd - state.displayBuy) * 0.14;
    state.displaySell += (state.sellUsd - state.displaySell) * 0.14;
    state.phase += 0.026;

    ctx.clearRect(0, 0, w, h);

    // Subtle calibration baseline + micro ticks
    ctx.strokeStyle = "rgba(255, 255, 255, 0.09)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(w, midY);
    ctx.stroke();

    const tickStep = w / 16;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.055)";
    for (let i = 1; i < 16; i++) {
      const x = i * tickStep;
      const tall = i % 4 === 0 ? 7 : 3;
      ctx.beginPath();
      ctx.moveTo(x, midY - tall);
      ctx.lineTo(x, midY + tall);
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

    // Subtle vertical cancellation field lines where opposing waves overlap
    const overlapAmp = Math.min(buyAmp, sellAmp);
    if (overlapAmp > 2 && !state.sybilMode) {
      ctx.save();
      ctx.strokeStyle = "rgba(245, 246, 242, 0.075)";
      ctx.lineWidth = 1;
      for (let i = 2; i < 30; i++) {
        const t = i / 32;
        const x = t * w;
        const yBuy = sampleWave(t, midY, overlapAmp, 2.2, 0);
        const ySell = sampleWave(t, midY, overlapAmp, 2.2, Math.PI);
        ctx.beginPath();
        ctx.moveTo(x, yBuy);
        ctx.lineTo(x, ySell);
        ctx.stroke();
      }
      ctx.restore();
    }

    // BUY wave (+0 deg, gold)
    if (buyAmp > 0.5) {
      drawRibbonWave(
        w,
        midY,
        buyAmp,
        2.2,
        0,
        "rgba(240, 185, 59, 0.9)",
        "rgba(240, 185, 59, 0.075)",
        1.7,
        true
      );
    }

    // SELL wave (180 deg inverted, emerald-green)
    if (sellAmp > 0.5) {
      drawRibbonWave(
        w,
        midY,
        sellAmp,
        2.2,
        Math.PI,
        "rgba(52, 211, 153, 0.9)",
        "rgba(52, 211, 153, 0.075)",
        1.7,
        true
      );
    }

    // PUBLIC ON-CHAIN NET RESIDUAL (solid crisp white or emerald flatline at 0!)
    const isCancelled = Math.abs(netAmp) < 1.2;
    const netColor = state.sybilMode ? "#e26d5a" : isCancelled ? "#34d399" : "#f5f6f2";
    ctx.save();
    ctx.shadowColor = isCancelled ? "rgba(52, 211, 153, 0.45)" : "rgba(245, 246, 242, 0.25)";
    ctx.shadowBlur = isCancelled ? 10 : 6;
    drawRibbonWave(w, midY, netAmp, 2.2, 0, netColor, null, 2.6, false);
    ctx.restore();

    // Subtle corner phase markers inside viewport
    ctx.save();
    ctx.font = '500 10px "IBM Plex Mono", monospace';
    ctx.fillStyle = "rgba(240, 185, 59, 0.72)";
    ctx.fillText("φ = 0°  +BUY", 12, 18);
    ctx.fillStyle = "rgba(52, 211, 153, 0.72)";
    ctx.fillText("φ = 180°  −SELL", 12, h - 10);
    ctx.fillStyle = "rgba(152, 160, 171, 0.65)";
    const tag = state.sybilMode ? "QUORUM MASK ACTIVE" : isCancelled ? "DESTRUCTIVE INTERFERENCE = 0" : "RESIDUAL TO RESERVE";
    const tw = ctx.measureText(tag).width;
    ctx.fillText(tag, w - tw - 12, 18);
    ctx.restore();

    requestAnimationFrame(render);
  }

  updateReadouts();
  requestAnimationFrame(render);

  return { applyPreset };
}
