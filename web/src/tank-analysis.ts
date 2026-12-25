import { tankDefaults, TankOptions } from "./tank-decode";

export type TankCandidate = { label: string; options: TankOptions };
export type TankAnalysis = {
  kind: "prism" | "transparent" | "default";
  confidence: "preset" | "strong" | "default";
  summary: string;
  candidates: TankCandidate[];
};

const sampleLimit = 16384;
const clamp = (value: number, lower: number, upper: number) => Math.max(lower, Math.min(upper, value));
const luminance = (pixels: Uint8ClampedArray, offset: number) => pixels[offset] * 0.299 + pixels[offset + 1] * 0.587 + pixels[offset + 2] * 0.114;

function percentile(histogram: Uint32Array, count: number, fraction: number) {
  let sum = 0;
  for (let i = 0; i < histogram.length; i++) {
    sum += histogram[i];
    if (sum >= Math.max(1, count * fraction)) return i;
  }
  return 0;
}

function sampleOffsets(width: number, height: number) {
  const columns = Math.min(width, sampleLimit, Math.max(1, Math.ceil(Math.sqrt(sampleLimit * width / height))));
  const rows = Math.min(height, Math.max(1, Math.floor(sampleLimit / columns)));
  const offsets = new Uint32Array(columns * rows);
  for (let row = 0; row < rows; row++) for (let column = 0; column < columns; column++) {
    const left = Math.floor(column * width / columns), top = Math.floor(row * height / rows);
    const cellWidth = Math.floor((column + 1) * width / columns) - left;
    const cellHeight = Math.floor((row + 1) * height / rows) - top;
    // Jitter within each cell to avoid aliasing the encoder's alternating rows/columns.
    const hash = (Math.imul(column + 1, 73856093) ^ Math.imul(row + 1, 19349663)) >>> 0;
    offsets[row * columns + column] = ((top + (hash >>> 16) % cellHeight) * width + left + hash % cellWidth) * 4;
  }
  return offsets;
}

function dedupeCandidates(list: TankCandidate[]) {
  const seen = new Set<string>();
  return list.filter(item => {
    const { mode, lower, upper, contrast } = item.options;
    const key = mode === "prism" ? `${mode}:${lower}:${upper}:${contrast}` : `${mode}:${contrast}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

type Trial = TankCandidate & { score: number; strong: boolean; endpoint: number };
function prismTrial(pixels: Uint8ClampedArray, width: number, height: number, offsets: Uint32Array, span: number, bright: boolean): Trial {
  const lower = bright ? 255 - span : 0, upper = bright ? 255 : span;
  const inside = (offset: number) => pixels[offset + 3] > 8 && luminance(pixels, offset) >= lower && luminance(pixels, offset) <= upper;
  const levels = new Uint32Array(256), endpoints = new Uint32Array(256);
  const cells = new Uint32Array(64), occupied = new Uint32Array(64);
  const tries = new Uint32Array(14), returns = new Uint32Array(14), differences = new Float64Array(14);
  let visible = 0, count = 0, adjacent = 0, crossings = 0, clipped = 0;
  for (const offset of offsets) {
    if (pixels[offset + 3] <= 8) continue;
    const position = offset / 4, x = position % width, y = Math.floor(position / width);
    const cell = Math.min(7, Math.floor(y * 8 / height)) * 8 + Math.min(7, Math.floor(x * 8 / width));
    cells[cell]++; visible++;
    if (!inside(offset)) continue;
    occupied[cell]++; count++;
    const value = luminance(pixels, offset);
    levels[clamp(Math.round((value - lower) * 255 / span), 0, 255)]++;
    const edge = bright ? 255 - Math.min(pixels[offset], pixels[offset + 1], pixels[offset + 2]) : Math.max(pixels[offset], pixels[offset + 1], pixels[offset + 2]);
    endpoints[edge]++;
    for (let c = 0; c < 3; c++) {
      // Allow modest per-channel headroom for saturated colors and JPEG ringing within the luminance band.
      if (pixels[offset + c] < lower - 8 || pixels[offset + c] > upper + 10) clipped++;
    }
    for (let axis = 0; axis < 2; axis++) {
      const remaining = axis === 0 ? width - x - 1 : height - y - 1, stride = axis === 0 ? 4 : width * 4;
      if (remaining < 1 || pixels[offset + stride + 3] <= 8) continue;
      adjacent++;
      if (inside(offset + stride)) continue;
      crossings++;
      for (let distance = 2; distance <= Math.min(8, remaining); distance++) {
        const other = offset + distance * stride, slot = axis * 7 + distance - 2;
        if (pixels[other + 3] <= 8) continue;
        tries[slot]++;
        if (!inside(other)) continue;
        returns[slot]++;
        differences[slot] += (Math.abs(pixels[offset] - pixels[other]) + Math.abs(pixels[offset + 1] - pixels[other + 1]) + Math.abs(pixels[offset + 2] - pixels[other + 2])) / (3 * span);
      }
    }
  }
  const fraction = count / Math.max(1, visible), crossing = crossings / Math.max(1, adjacent);
  const spread = (percentile(levels, count, 0.95) - percentile(levels, count, 0.05)) / 255;
  let recurrence = 0, coherence = 0;
  for (let i = 0; i < tries.length; i++) {
    if (tries[i] < Math.max(24, count * 0.08)) continue;
    const ratio = returns[i] / tries[i], smoothness = 1 - clamp(differences[i] / Math.max(1, returns[i]) / 0.28, 0, 1);
    if (ratio * smoothness > recurrence * coherence) { recurrence = ratio; coherence = smoothness; }
  }
  let coveredCells = 0, totalCells = 0;
  for (let i = 0; i < cells.length; i++) if (cells[i] >= 4) {
    totalCells++;
    if (occupied[i] / cells[i] >= 0.04) coveredCells++;
  }
  const coverage = coveredCells / Math.max(1, totalCells), validChannels = 1 - clipped / Math.max(1, count * 3);
  const plausible = fraction >= 0.04 && fraction <= 0.85 && count >= 64;
  const score = plausible ? (Math.min(1, crossing / 0.5) * 0.3 + recurrence * 0.4 + coherence * 0.3)
    * coverage * Math.min(1, fraction / 0.2) * Math.min(1, spread / 0.65) * validChannels : 0;
  const strong = plausible && crossing >= 0.35 && recurrence >= 0.75 && coherence >= 0.5 && coverage >= 0.65 && spread >= 0.25 && validChannels >= 0.9 && score >= 0.6;
  // Keep contrast neutral (0) and diffusion iterations at 16 so heuristic bands never clip or leave holes.
  return { label: bright ? "亮底光棱" : "暗底光棱", options: { ...tankDefaults, lower, upper, contrast: 0, iterations: tankDefaults.iterations },
    score, strong, endpoint: clamp(percentile(endpoints, count, 0.995) + 1, 4, 112) };
}

export function analyzeTank(pixels: Uint8ClampedArray, width: number, height: number, preset?: Partial<TankOptions> | null): TankAnalysis {
  const standard: TankCandidate = { label: "标准暗底", options: { ...tankDefaults } };
  if (preset) {
    const presetOptions: TankOptions = { ...tankDefaults, ...preset, mode: "prism", iterations: tankDefaults.iterations };
    return {
      kind: "prism",
      confidence: "preset",
      summary: "已读取 Prism 内嵌参数",
      candidates: dedupeCandidates([{ label: "内嵌参数", options: presetOptions }, standard])
    };
  }
  const offsets = sampleOffsets(width, height), trials: Trial[] = [];
  let transparent = 0;
  for (const offset of offsets) if (pixels[offset + 3] < 250) transparent++;
  const hasTransparency = transparent / Math.max(1, offsets.length) >= 0.02;

  for (const bright of [false, true]) {
    for (const span of [8, 12, 16, 24, 32, 48, 64, 96]) trials.push(prismTrial(pixels, width, height, offsets, span, bright));
    const best = trials.filter(trial => (trial.options.lower > 0) === bright).sort((a, b) => b.score - a.score).slice(0, 2);
    for (const trial of best) {
      if (!trials.some(other => other.options.lower === (bright ? 255 - trial.endpoint : 0) && other.options.upper === (bright ? 255 : trial.endpoint))) {
        trials.push(prismTrial(pixels, width, height, offsets, trial.endpoint, bright));
      }
    }
  }
  const dark = trials.filter(trial => trial.options.lower === 0).sort((a, b) => b.score - a.score || a.options.upper - b.options.upper)[0];
  const bright = trials.filter(trial => trial.options.upper === 255).sort((a, b) => b.score - a.score || (b.options.lower - a.options.lower))[0];
  const reverseDefault: TankCandidate = {
    label: "亮底反色",
    options: bright && bright.score >= 0.35 ? bright.options : { ...tankDefaults, lower: 231, upper: 255 }
  };
  const blackMirage: TankCandidate = { label: "黑底幻影", options: { ...tankDefaults, mode: "black", contrast: 0 } };
  const whiteMirage: TankCandidate = { label: "白底幻影", options: { ...tankDefaults, mode: "white", contrast: 0 } };

  if (hasTransparency && !dark?.strong && !bright?.strong) {
    return {
      kind: "transparent",
      confidence: "default",
      summary: "检测到透明通道 · 默认黑底显形",
      candidates: dedupeCandidates([blackMirage, whiteMirage, standard])
    };
  }
  if (bright?.strong && (!dark?.strong || bright.score >= dark.score + 0.08)) {
    return {
      kind: "prism",
      confidence: "strong",
      summary: "检测到亮底反色光棱",
      candidates: dedupeCandidates([{ label: "亮底光棱", options: bright.options }, standard, ...(hasTransparency ? [blackMirage, whiteMirage] : [])])
    };
  }
  const extras: TankCandidate[] = [];
  if (dark?.strong && Math.abs(dark.options.upper - 24) >= 6) {
    extras.push({ label: "检测暗底", options: dark.options });
  }
  extras.push(reverseDefault);
  if (hasTransparency) extras.push(blackMirage, whiteMirage);
  return {
    kind: dark?.strong ? "prism" : "default",
    confidence: dark?.strong ? "strong" : "default",
    summary: dark?.strong ? "默认 0–24 已显形 · 检测到光棱特征" : "默认 0–24 已显形 · 可微调上限",
    candidates: dedupeCandidates([standard, ...extras])
  };
}
