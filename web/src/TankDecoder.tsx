import { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, useEffect, useEffectEvent, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Download, RotateCw } from "lucide-react";
import { Asset, base } from "./api";
import { Dialog, isTextInput } from "./components";
import { ImageViewer } from "./ImageViewer";
import { clampTankOptions, parseTankPresetText, readExifOrientation, readTankPreset, sniffImageMime, tankDefaults, tankMaxBytes, tankMaxIterations, tankMaxLosslessBytes, tankMaxPixels, TankOptions } from "./tank-decode";
import { TankAnalysis } from "./tank-analysis";
import thirdPartyNotices from "../../docs/THIRD_PARTY_NOTICES.md?raw";

type DecodedFrame = {
  codedWidth: number;
  codedHeight: number;
  allocationSize(options?: { format?: string }): number;
  copyTo(destination: ArrayBufferView | ArrayBuffer, options?: { format?: string }): Promise<unknown>;
  close(): void;
};
type WebCodecsImageDecoderCtor = {
  new (init: { data: BufferSource; type: string; colorSpaceConversion?: "none" | "default"; preferAnimation?: boolean }): {
    decode(): Promise<{ image: DecodedFrame }>;
    close(): void;
  };
  isTypeSupported(type: string): Promise<boolean>;
};

const directTankFormat = /^(jpe?g|png|webp|avif|bmp|ico)$/;
const serverTankFormat = /^(heic|heif|tiff?)$/;

function assetFormat(asset: Asset) {
  return (asset.format || asset.name.split(".").pop() || "").toLowerCase();
}

export function canDecodeTank(asset: Asset) {
  const format = assetFormat(asset);
  return asset.kind === "image" && asset.mime !== "image/svg+xml" && !!asset.originalUrl && asset.width > 0 && asset.height > 0
    && (directTankFormat.test(format) || serverTankFormat.test(format));
}

function needsServerLossless(asset: Asset) {
  return serverTankFormat.test(assetFormat(asset));
}

export function TankRevealGlyph({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2.2" y="13.5" width="17.2" height="5.8" rx="2.9" />
      <circle cx="6.2" cy="16.4" r="1" fill="currentColor" stroke="none" />
      <circle cx="10.8" cy="16.4" r="1" fill="currentColor" stroke="none" />
      <circle cx="15.4" cy="16.4" r="1" fill="currentColor" stroke="none" />
      <path d="M5.8 13.5 7.2 9.1a1.7 1.7 0 0 1 1.6-1.2h4.4a1.7 1.7 0 0 1 1.6 1.2l1.2 4.4" />
      <path d="M15.4 10.6h6.2" />
      <path d="M18.6 2.2q0 3.1 3.1 3.1-3.1 0-3.1 3.1 0-3.1-3.1-3.1 3.1 0 3.1-3.1Z" fill="currentColor" stroke="none" />
    </svg>
  );
}

async function fetchBoundedImage(url: string, maxBytes: number, fallbackMime: string, signal: AbortSignal) {
  const response = await fetch(url, { credentials: "same-origin", signal });
  if (!response.ok) {
    if (response.status === 401) throw new Error("登录已失效，请重新登录");
    let detail = "";
    try {
      const payload = await response.json() as { error?: string };
      if (payload?.error) detail = payload.error;
    } catch { /* ignore non-JSON error body */ }
    throw new Error(detail || "原图加载失败");
  }
  if (!response.body) throw new Error("浏览器不支持读取原图");
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error(`图片超过浏览器显形的 ${Math.round(maxBytes / (1024 * 1024))} MiB 限制`);
    }
    chunks.push(value);
  }
  const mime = response.headers.get("Content-Type")?.split(";")[0]?.trim() || fallbackMime;
  const blob = new Blob(chunks, { type: mime });
  const buffer = await blob.arrayBuffer();
  const headerPreset = parseTankPresetText(response.headers.get("X-Curio-Tank-Preset") || "");
  return { blob, buffer, mime, headerPreset };
}

async function decodeOriginalPixels(blob: Blob, buffer: ArrayBuffer, fallbackMime: string) {
  const mime = sniffImageMime(buffer, fallbackMime);
  const orientation = readExifOrientation(buffer);
  const Decoder = (globalThis as { ImageDecoder?: WebCodecsImageDecoderCtor }).ImageDecoder;
  // Prefer WebCodecs ImageDecoder to bypass 2D canvas alpha premultiplication and ICC conversion.
  if (orientation === 1 && Decoder && mime) {
    try {
      if (await Decoder.isTypeSupported(mime)) {
        const decoder = new Decoder({ data: buffer, type: mime, colorSpaceConversion: "none", preferAnimation: false });
        try {
          const { image } = await decoder.decode();
          try {
            const width = image.codedWidth;
            const height = image.codedHeight;
            if (width > 0 && height > 0) {
              if (width * height > tankMaxPixels) throw new Error("原图超过浏览器显形的 2500 万像素限制");
              const expected = width * height * 4;
              if (image.allocationSize({ format: "RGBA" }) === expected) {
                const out = new ArrayBuffer(expected);
                await image.copyTo(out, { format: "RGBA" });
                return { width, height, pixels: new Uint8ClampedArray(out) };
              }
            }
          } finally { image.close(); }
        } finally { decoder.close(); }
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes("万像素限制")) throw error;
    }
  }
  const bitmap = await createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
  try {
    if (bitmap.width * bitmap.height > tankMaxPixels) throw new Error("原图超过浏览器显形的 2500 万像素限制");
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width; canvas.height = bitmap.height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("浏览器不支持图片显形");
    context.drawImage(bitmap, 0, 0);
    const pixels = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
    canvas.width = canvas.height = 0;
    return { width: bitmap.width, height: bitmap.height, pixels };
  } finally { bitmap.close(); }
}

function NumericField({ value, min, max, step = 1, disabled, ariaLabel, className, onChange }: {
  value: number; min: number; max: number; step?: number; disabled?: boolean; ariaLabel: string; className: string; onChange: (value: number) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(String(value));
  const shown = editing ? draft : String(value);
  function commit(raw: string) {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isFinite(parsed)) {
      const clamped = Math.max(min, Math.min(max, parsed));
      if (clamped !== value) onChange(clamped);
      setDraft(String(clamped));
    } else {
      setDraft(String(value));
    }
  }
  function keyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      const delta = (event.shiftKey ? Math.max(5, step * 5) : step) * (event.key === "ArrowUp" ? 1 : -1);
      const next = Math.max(min, Math.min(max, value + delta));
      onChange(next);
      setDraft(String(next));
    } else if (event.key === "Enter") {
      commit(shown);
    }
  }
  return <input
    type="text"
    inputMode={min < 0 ? "text" : "numeric"}
    className={className}
    aria-label={ariaLabel}
    disabled={disabled}
    value={shown}
    onFocus={() => { setEditing(true); setDraft(String(value)); }}
    onBlur={() => { setEditing(false); commit(draft); }}
    onChange={event => {
      const text = event.currentTarget.value;
      setDraft(text);
      if (/^-?\d+$/.test(text.trim())) {
        const parsed = Number.parseInt(text.trim(), 10);
        if (parsed >= min && parsed <= max) onChange(parsed);
      }
    }}
    onKeyDown={keyDown}
  />;
}

function DualRangeSlider({ lower, upper, disabled, onLower, onUpper }: {
  lower: number; upper: number; disabled?: boolean; onLower: (value: number) => void; onUpper: (value: number) => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  function pointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (disabled || event.button !== 0 || event.target instanceof HTMLInputElement || !track.current) return;
    const rect = track.current.getBoundingClientRect();
    const usable = rect.width - 15;
    if (usable <= 0) return;
    const raw = Math.max(0, Math.min(255, Math.round(((event.clientX - rect.left - 7.5) / usable) * 255)));
    if (Math.abs(raw - lower) <= Math.abs(raw - upper)) onLower(Math.min(raw, upper - 1));
    else onUpper(Math.max(raw, lower + 1));
  }
  const lowerPriority = lower > 240;
  return <div ref={track} className={`tank-dual-range ${disabled ? "is-disabled" : ""}`} onPointerDown={pointerDown}>
    <div className="tank-range-track">
      <div className="tank-range-fill" style={{ left: `${(lower / 255) * 100}%`, width: `${((upper - lower) / 255) * 100}%` }} />
    </div>
    <input type="range" min={0} max={255} step={1} value={lower} disabled={disabled} aria-label="色阶下限"
      style={{ zIndex: lowerPriority ? 4 : 3 }}
      onChange={event => onLower(Math.min(Number(event.currentTarget.value), upper - 1))} />
    <input type="range" min={0} max={255} step={1} value={upper} disabled={disabled} aria-label="色阶上限"
      style={{ zIndex: lowerPriority ? 3 : 4 }}
      onChange={event => onUpper(Math.max(Number(event.currentTarget.value), lower + 1))} />
  </div>;
}

function candidateMatches(current: TankOptions, candidate: TankOptions) {
  if (current.mode !== candidate.mode) return false;
  if (current.contrast !== candidate.contrast) return false;
  if (current.mode === "prism") return current.lower === candidate.lower && current.upper === candidate.upper;
  return true;
}

export function TankDecoder({ asset, close, previous, next }: { asset: Asset; close: () => void; previous?: () => void; next?: () => void }) {
  const worker = useRef<Worker | null>(null);
  const request = useRef(0);
  const exportUrl = useRef("");
  const renderedRequest = useRef(0);
  const currentBitmap = useRef<ImageBitmap | null>(null);
  const inFlight = useRef<"decode" | "export" | null>(null);
  const pending = useRef<{ type: "decode" | "export"; id: number; options: TankOptions } | null>(null);
  const exportRequested = useRef(false);
  const hasLoadedOnce = useRef(false);
  const [options, setOptions] = useState<TankOptions>({ ...tankDefaults });
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const [keepParams, setKeepParams] = useState(true);
  const keepParamsRef = useRef(keepParams);
  keepParamsRef.current = keepParams;
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const [analysis, setAnalysis] = useState<TankAnalysis>();
  const [compare, setCompare] = useState(false);
  const [original, setOriginal] = useState("");
  const [result, setResult] = useState<{ pixels?: ImageData; bitmap?: ImageBitmap }>();
  const [exporting, setExporting] = useState(false);
  const [engine, setEngine] = useState("");
  const [gpuAvailable, setGpuAvailable] = useState(true);
  const [nativePreview, setNativePreview] = useState(true);
  const [loadingPhase, setLoadingPhase] = useState<"original" | "converting" | "analyzing">("original");
  const [convertedLossless, setConvertedLossless] = useState(false);
  const [dimensions, setDimensions] = useState({ width: asset.width, height: asset.height });

  function update(patch: Partial<TankOptions>) {
    if (exportRequested.current) return;
    request.current++;
    pending.current = null;
    setOptions(value => clampTankOptions({ ...value, ...patch }));
    setCompare(false);
    setError("");
  }
  function dispatch() {
    if (inFlight.current || !pending.current || !worker.current) return;
    inFlight.current = pending.current.type;
    worker.current.postMessage(pending.current);
    pending.current = null;
  }
  const message = useEffectEvent((event: MessageEvent) => {
    if (event.data.type === "ready") {
      const nextAnalysis = event.data.analysis as TankAnalysis;
      setAnalysis(nextAnalysis);
      setGpuAvailable(!!event.data.gpu);
      const nextOptions = nextAnalysis.confidence === "preset"
        ? clampTankOptions(nextAnalysis.candidates[0].options)
        : hasLoadedOnce.current && keepParamsRef.current
          ? optionsRef.current
          : clampTankOptions(nextAnalysis.candidates[0].options);
      hasLoadedOnce.current = true;
      setOptions(nextOptions);
      setCompare(false);
      setReady(true);
      return;
    }
    if (event.data.type === "error" && !ready) { setError(`图片分析失败：${event.data.error}`); return; }
    // Keep only the latest pending parameters while one decode is running.
    const operation = inFlight.current;
    inFlight.current = null;
    dispatch();
    const id = event.data.id;
    if (!worker.current || id < renderedRequest.current) { event.data.bitmap?.close(); return; }
    if (event.data.type === "error") {
      if (id === request.current) {
        setError(`显形失败：${event.data.error}`);
        if (operation === "export") finishExport();
      }
      return;
    }
    if (event.data.type === "export") { void saveExport(event.data); return; }
    try {
      // Present completed frames during a drag, even while newer parameters are queued.
      renderedRequest.current = id;
      currentBitmap.current?.close();
      currentBitmap.current = event.data.bitmap || null;
      setResult(event.data.bitmap ? { bitmap: event.data.bitmap }
        : { pixels: new ImageData(event.data.pixels, event.data.width, event.data.height) });
      setEngine(event.data.engine);
      setNativePreview(event.data.native !== false);
    } catch (error) {
      if (id === request.current) setError(error instanceof Error ? error.message : String(error));
    }
  });
  function finishExport() {
    exportRequested.current = false;
    if (!worker.current) return;
    setExporting(false);
    if (renderedRequest.current < request.current) {
      pending.current = { type: "decode", id: request.current, options: optionsRef.current };
      dispatch();
    }
  }
  async function saveExport(data: { id: number; pixels: Uint8ClampedArray<ArrayBuffer>; width: number; height: number }) {
    const id = data.id;
    try {
      const canvas = document.createElement("canvas");
      canvas.width = data.width; canvas.height = data.height;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("浏览器不支持图片导出");
      context.putImageData(new ImageData(data.pixels, data.width, data.height), 0, 0);
      const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("PNG 导出失败")), "image/png"));
      canvas.width = canvas.height = 0;
      if (id !== request.current || !worker.current) return;
      const url = URL.createObjectURL(blob);
      if (exportUrl.current) URL.revokeObjectURL(exportUrl.current);
      exportUrl.current = url;
      const link = document.createElement("a");
      link.href = url;
      link.download = `${asset.name.replace(/\.[^.]+$/, "")}-显形.png`;
      link.click();
    } catch (error) {
      if (id === request.current && worker.current) setError(error instanceof Error ? error.message : String(error));
    } finally {
      finishExport();
    }
  }
  function download() {
    if (!ready || !result || error || exportRequested.current || !worker.current) return;
    exportRequested.current = true;
    setExporting(true);
    pending.current = { type: "export", id: request.current, options };
    dispatch();
  }
  const navigateKeys = useEffectEvent((event: KeyboardEvent) => {
    if (exportRequested.current || event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey || isTextInput(event.target)) return;
    if (event.key === "ArrowLeft" && previous) { event.preventDefault(); previous(); }
    else if (event.key === "ArrowRight" && next) { event.preventDefault(); next(); }
  });
  useEffect(() => {
    window.addEventListener("keydown", navigateKeys);
    return () => window.removeEventListener("keydown", navigateKeys);
  }, []);
  useEffect(() => {
    const abort = new AbortController();
    let originalUrl = "";
    const serverLossless = needsServerLossless(asset);
    setReady(false);
    setError("");
    setAnalysis(undefined);
    setResult(undefined);
    setEngine("");
    setNativePreview(true);
    setExporting(false);
    setCompare(false);
    setOriginal("");
    setLoadingPhase(serverLossless ? "converting" : "original");
    setConvertedLossless(serverLossless);
    setDimensions({ width: asset.width, height: asset.height });
    async function load() {
      try {
        if (asset.size > tankMaxBytes || asset.width * asset.height > tankMaxPixels) throw new Error("浏览器显形支持不超过 64 MiB、2500 万像素的图片；原件仍可正常下载。");
        const losslessUrl = `${base}api/assets/${asset.id}/lossless-png`;
        let blob: Blob;
        let metadata: Partial<TankOptions> | null = null;
        let decoded: { width: number; height: number; pixels: Uint8ClampedArray<ArrayBuffer> };
        if (serverLossless) {
          const fetched = await fetchBoundedImage(losslessUrl, tankMaxLosslessBytes, "image/png", abort.signal);
          if (abort.signal.aborted) return;
          blob = fetched.blob;
          metadata = fetched.headerPreset || readTankPreset(fetched.buffer);
          decoded = await decodeOriginalPixels(fetched.blob, fetched.buffer, "image/png");
        } else {
          const fetched = await fetchBoundedImage(asset.originalUrl, tankMaxBytes, asset.mime, abort.signal);
          if (abort.signal.aborted) return;
          blob = fetched.blob;
          metadata = readTankPreset(fetched.buffer);
          try {
            decoded = await decodeOriginalPixels(fetched.blob, fetched.buffer, asset.mime);
          } catch (decodeError) {
            if (abort.signal.aborted || (decodeError instanceof Error && decodeError.message.includes("万像素限制"))) throw decodeError;
            // Fall back to server-side lossless PNG when the browser lacks native codec support.
            setLoadingPhase("converting");
            setConvertedLossless(true);
            const fallback = await fetchBoundedImage(losslessUrl, tankMaxLosslessBytes, "image/png", abort.signal);
            if (abort.signal.aborted) return;
            blob = fallback.blob;
            metadata = metadata || fallback.headerPreset || readTankPreset(fallback.buffer);
            decoded = await decodeOriginalPixels(fallback.blob, fallback.buffer, "image/png");
          }
        }
        if (abort.signal.aborted) return;
        setLoadingPhase("analyzing");
        setDimensions({ width: decoded.width, height: decoded.height });
        originalUrl = URL.createObjectURL(blob);
        setOriginal(originalUrl);
        const instance = new Worker(new URL("./tank-decode.worker.ts", import.meta.url), { type: "module" });
        worker.current = instance;
        instance.onmessage = message;
        instance.onerror = () => { setError("显形处理器启动失败，请关闭后重试"); setReady(false); exportRequested.current = false; setExporting(false); };
        instance.postMessage({ type: "init", width: decoded.width, height: decoded.height, pixels: decoded.pixels, preset: metadata }, [decoded.pixels.buffer]);
      } catch (error) {
        if (!abort.signal.aborted) setError(error instanceof Error ? error.message : String(error));
      }
    }
    void load();
    return () => {
      abort.abort();
      request.current++;
      renderedRequest.current = request.current;
      inFlight.current = null;
      pending.current = null;
      exportRequested.current = false;
      worker.current?.terminate();
      worker.current = null;
      if (originalUrl) URL.revokeObjectURL(originalUrl);
      if (exportUrl.current) { URL.revokeObjectURL(exportUrl.current); exportUrl.current = ""; }
      currentBitmap.current?.close();
      currentBitmap.current = null;
    };
  }, [asset.id]);
  useEffect(() => {
    if (!ready || exportRequested.current) return;
    const id = ++request.current;
    pending.current = { type: "decode", id, options };
    const frame = window.requestAnimationFrame(dispatch);
    return () => window.cancelAnimationFrame(frame);
  }, [ready, options]);

  const viewingAsset = { ...asset, ...dimensions, hasAlpha: compare ? asset.hasAlpha : options.mode === "prism", previewUrl: original || asset.previewUrl };
  const statusLabel = compare
    ? (convertedLossless ? "原图（无损 PNG）" : "原图")
    : result
      ? `${nativePreview ? "原分辨率" : "预览"} · ${engine}`
      : error
        ? "原图"
        : <><RotateCw size={12} className="spin" />{ready ? "正在显形" : loadingPhase === "converting" ? "正在无损转 PNG" : loadingPhase === "analyzing" ? "正在分析" : "正在读取原图"}</>;
  const showIterations = options.mode === "prism" && options.fill === "ltavg" && gpuAvailable && engine !== "CPU";
  const resetTarget = analysis?.candidates[0].options ?? { ...tankDefaults };
  const formatTag = convertedLossless ? `${assetFormat(asset).toUpperCase()} → PNG · ` : "";

  return <Dialog title="坦克显形" close={close} wide>
    <div className="tank-decoder">
      <div className="tank-preview">
        <ImageViewer key={asset.id} asset={viewingAsset} defaultBackground="light" sourceOverride={original || undefined} pixels={compare ? undefined : result?.pixels} bitmap={compare ? undefined : result?.bitmap} />
        <div className="tank-preview-status" role="status">{statusLabel}</div>
        {previous && <button type="button" className="viewer-step previous tank-step" aria-label="上一张图片" title="上一张 (←)" disabled={exporting} onClick={previous}><ChevronLeft size={21} /></button>}
        {next && <button type="button" className="viewer-step next tank-step" aria-label="下一张图片" title="下一张 (→)" disabled={exporting} onClick={next}><ChevronRight size={21} /></button>}
      </div>
      <div className="tank-controls">
        <div className="tank-meta">
          <strong title={asset.title || asset.name}>{asset.title || asset.name}</strong>
          <span>{formatTag}{dimensions.width} × {dimensions.height}</span>
        </div>

        <div className="tank-modes" role="group" aria-label="显形模式">
          {([["prism", "光棱显形"], ["black", "黑底幻影"], ["white", "白底幻影"]] as const).map(([mode, label]) => (
            <button key={mode} type="button" className={options.mode === mode ? "is-selected" : ""} aria-pressed={options.mode === mode} disabled={!ready || exporting} onClick={() => update({ mode })}>{label}</button>
          ))}
        </div>

        {analysis && <div className="tank-presets">
          <div className="tank-presets-head">{analysis.summary}</div>
          <div className="tank-chips">
            {analysis.candidates.map((candidate, index) => {
              const selected = candidateMatches(options, candidate.options);
              return <button key={index} type="button" className={`tank-chip ${selected ? "is-selected" : ""}`} disabled={!ready || exporting} aria-pressed={selected} onClick={() => update(candidate.options)}>
                <span>{candidate.label}</span>
                {candidate.options.mode === "prism" && <small>{candidate.options.lower}–{candidate.options.upper}</small>}
              </button>;
            })}
          </div>
        </div>}

        {options.mode === "prism" ? <>
          <div className="tank-field">
            <div className="tank-field-head">
              <span>色阶阈值</span>
              <span className="tank-hint">多数仅需调上限</span>
            </div>
            <DualRangeSlider
              lower={options.lower}
              upper={options.upper}
              disabled={!ready || exporting}
              onLower={lower => update({ lower })}
              onUpper={upper => update({ upper })}
            />
            <div className="tank-number-pair">
              <div className="tank-number-box">
                <span>下限</span>
                <NumericField className="tank-number-input" ariaLabel="色阶下限数值" value={options.lower} min={0} max={options.upper - 1} disabled={!ready || exporting} onChange={lower => update({ lower })} />
              </div>
              <div className="tank-number-box">
                <span>上限</span>
                <NumericField className="tank-number-input" ariaLabel="色阶上限数值" value={options.upper} min={options.lower + 1} max={255} disabled={!ready || exporting} onChange={upper => update({ upper })} />
              </div>
            </div>
          </div>
        </> : <p className="form-help">使用纯{options.mode === "black" ? "黑" : "白"}色合成透明像素，查看传统幻影坦克。</p>}

        <div className="tank-field">
          <div className="tank-field-head">
            <span>对比度</span>
            <div className="tank-field-tools">
              {options.contrast !== 0 && <button type="button" className="tank-mini-button" disabled={!ready || exporting} onClick={() => update({ contrast: 0 })}>归零</button>}
              <NumericField className="tank-inline-input" ariaLabel="对比度数值" value={options.contrast} min={-255} max={255} step={5} disabled={!ready || exporting} onChange={contrast => update({ contrast })} />
            </div>
          </div>
          <input type="range" className="tank-slider" min={-255} max={255} step={1} value={options.contrast} aria-label="对比度" disabled={!ready || exporting} onChange={event => update({ contrast: Number(event.currentTarget.value) })} />
        </div>

        {options.mode === "prism" && <>
          <div className="tank-field">
            <div className="tank-field-head"><span>表图填充</span></div>
            <select className="tank-select" aria-label="表图填充" value={options.fill} disabled={!ready || exporting} onChange={event => update({ fill: event.target.value as TankOptions["fill"] })}>
              <option value="ltavg">邻域平均填充</option>
              <option value="transparent">置为透明</option>
              <option value="black">置为黑色</option>
              <option value="white">置为白色</option>
              <option value="lcopy">复制左侧像素</option>
              <option value="tcopy">复制上方像素</option>
            </select>
          </div>
          {showIterations && <div className="tank-field">
            <div className="tank-field-head">
              <span>扩散迭代轮数</span>
              <NumericField className="tank-inline-input" ariaLabel="扩散迭代轮数数值" value={options.iterations} min={0} max={tankMaxIterations} disabled={!ready || exporting} onChange={iterations => update({ iterations })} />
            </div>
            <input type="range" className="tank-slider" min={0} max={tankMaxIterations} step={1} value={options.iterations} aria-label="扩散迭代轮数" disabled={!ready || exporting} onChange={event => update({ iterations: Number(event.currentTarget.value) })} />
          </div>}
          {options.fill === "ltavg" && (!gpuAvailable || engine === "CPU") && <p className="form-help">当前为 CPU 兼容填充（不使用扩散轮数）。</p>}
        </>}

        {(previous || next) && <label className="tank-sticky">
          <input type="checkbox" checked={keepParams} disabled={exporting} onChange={event => setKeepParams(event.currentTarget.checked)} />
          <span>切图保持当前参数（有内嵌参数时自动覆盖）</span>
        </label>}

        {error && <div className="inline-error" role="alert">{error}</div>}

        <div className="tank-footer">
          <div className="tank-buttons">
            <button type="button" className="button" disabled={!original || !result} aria-pressed={compare} onClick={() => setCompare(!compare)}>{compare ? "查看显形" : "对比原图"}</button>
            <button type="button" className="button subtle" disabled={!ready || exporting} onClick={() => update(resetTarget)}>{analysis?.confidence === "preset" ? "恢复内嵌" : "重置参数"}</button>
          </div>
          <button type="button" className="button primary" disabled={!ready || !result || !!error || exporting} onClick={() => void download()}>
            {exporting ? <RotateCw size={15} className="spin" /> : <Download size={15} />}
            {exporting ? "正在导出 PNG" : "下载显形 PNG"}
          </button>
          <div className="tank-credits">
            <a href="https://prism.uyanide.com/" target="_blank" rel="noreferrer">Prism / Uyanide</a>
            <span>·</span>
            <a href={`data:text/plain;charset=utf-8,${encodeURIComponent(thirdPartyNotices)}`} download="Curio-Third-Party-Notices.txt">MIT 许可</a>
            <span>·</span>
            <span>本地显形不改原件</span>
          </div>
        </div>
      </div>
    </div>
  </Dialog>;
}
