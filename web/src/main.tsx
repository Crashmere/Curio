import { CSSProperties, StrictMode, useDeferredValue, useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { ArrowDownWideNarrow, Check, CircleAlert, Copy, Download, Eye, EyeOff, Folder, Gamepad2, Grid2X2, Group, Image, Inbox, Layers3, Menu, MoreHorizontal, Pin, Plus, RefreshCw, RotateCw, Search, SlidersHorizontal, Star, Tag, Trash2, Ungroup, Unlink, Upload, X } from "lucide-react";
import { api, ApiError, Asset, AssetPage, base, bytes, CollectionGroupState, CollectionIndexGroup, Entity, Game, gameLabel, Info, Job, JobFilter, JobPage, MediaGroup, Patch, Scope, scoped, supportsGameMedia, UploadSession, View } from "./api";
import { GameEditor, GamesGrid, RemoveGame, ScreenshotEditor } from "./Games";
import { Dialog, Empty, isTextInput, stateNames } from "./components";
import { Brand } from "./Brand";
import { MediaCard } from "./MediaCard";
import { TagChip } from "./TagChip";
import { CollectionGallery, collectionEntries } from "./CollectionGallery";
import { CollectionSimilarity } from "./CollectionSimilarity";
import { GroupFormation, MasonryGallery } from "./MasonryGallery";
import { GroupEditor } from "./GroupEditor";
import { GROUP_PAGE_SIZE, loadAssetIds, loadGroupSlice } from "./groupMedia";
import { EntityPicker } from "./EntityPicker";
import { EntityGrid } from "./EntityGrid";
import { CollectionIndex } from "./CollectionIndex";
import { CollectionIndexGroupEditor, RemoveCollectionIndexGroup } from "./CollectionIndexDialogs";
import { navigationPath, readNavigation } from "./navigation";
import { UploadPanel } from "./UploadPanel";
import { Viewer } from "./Viewer";
import { canDecodeTank } from "./TankDecoder";
import { CollapsibleRegion, MotionPresence, useSlidingIndicator } from "./motion";
import * as importer from "./upload";
import "./style.css";
import "./motion.css";

type Filter = { kind: string; format: string; aspect: string; minWidth: string; minHeight: string; maxWidth: string; maxHeight: string; minDuration: string; maxDuration: string; minSize: string; maxSize: string };
const emptyFilter: Filter = { kind: "", format: "", aspect: "", minWidth: "", minHeight: "", maxWidth: "", maxHeight: "", minDuration: "", maxDuration: "", minSize: "", maxSize: "" };
type Modal = { type: "upload" } | { type: "similarity"; collection: Entity } | { type: "group"; group?: MediaGroup; ids?: string[] } | { type: "collection-group"; group?: CollectionIndexGroup; collection?: Entity } | { type: "remove-collection-group"; group: CollectionIndexGroup } | { type: "game"; game?: Game } | { type: "remove-game"; game: Game } | { type: "screenshots"; ids: string[] } | { type: "entity"; kind: "tags" | "collections"; entity?: Entity; renameOnly?: boolean; groupId?: string } | { type: "memberships"; kind: "tags" | "collections"; ids: string[]; preserveCollectionGroups?: Patch["preserveCollectionGroups"] } | { type: "purge"; ids: string[] } | { type: "remove-entity"; kind: "tags" | "collections"; entity: Entity };
const viewLabels: Record<View, string> = { all: "全部素材", inbox: "未整理", starred: "星标", collections: "收藏集", tags: "标签", trash: "回收站", jobs: "任务中心", games: "游戏截图", screenshots: "全部游戏截图" };
type Toast = { message: string; undo?: () => Promise<void> };
type UploadTarget = { scope: Scope; displayScope?: Scope; tagIds: string[]; collectionIds: string[]; gameId: string; screenshot: boolean; expectedHash?: string };

function readFlatCollections(): Set<string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem("curio:flat-collections") ?? "[]");
    return new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);
  } catch { return new Set(); }
}

function App() {
  const [scope, setScope] = useState<Scope>("normal");
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const [navigation, setNavigation] = useState(() => readNavigation(window.location.pathname, base));
  const { view, tagId, collectionId, gameId } = navigation;
  const [flatCollections, setFlatCollections] = useState(readFlatCollections);
  const groupedCollection = !!collectionId && !flatCollections.has(collectionId);
  const [loadedGroupedCollection, setLoadedGroupedCollection] = useState(groupedCollection);
  const [query, setQuery] = useState("");
  const search = useDeferredValue(query);
  const [filters, setFilters] = useState<Filter>(emptyFilter);
  const [sort, setSort] = useState(() => navigation.view === "screenshots" ? "capturedNewest" : "newest");
  const [density, setDensity] = useState(225);
  const [assets, setAssets] = useState<Asset[]>([]);
  const [groups, setGroups] = useState<MediaGroup[]>([]);
  const [groupPages, setGroupPages] = useState<Record<string, AssetPage>>({});
  const [groupLoading, setGroupLoading] = useState(new Set<string>());
  const [groupErrors, setGroupErrors] = useState<Record<string, string>>({});
  const [extraAssets, setExtraAssets] = useState<Record<string, Asset>>({});
  const [expandedGroups, setExpandedGroups] = useState(new Set<string>());
  const [groupFormation, setGroupFormation] = useState<GroupFormation>();
  const [total, setTotal] = useState(0);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [info, setInfo] = useState<Info>();
  const [tags, setTags] = useState<Entity[]>([]);
  const [collections, setCollections] = useState<Entity[]>([]);
  const [collectionLayout, setCollectionLayout] = useState<CollectionGroupState>({ revision: 0, groups: [], collectionOrder: [] });
  const collectionLayoutRef = useRef(collectionLayout);
  const collectionLayoutEpoch = useRef(0);
  const collectionLayoutSaving = useRef(false);
  const pinnedCollections = collections.filter(collection => collection.pinned);
  const [games, setGames] = useState<Game[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [jobFilter, setJobFilter] = useState<JobFilter>("all");
  const [jobTotal, setJobTotal] = useState(0);
  const [jobNextOffset, setJobNextOffset] = useState<number | null>(null);
  const [loadedCatalogScope, setLoadedCatalogScope] = useState<Scope | "">("");
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState("");
  const [viewLoading, setViewLoading] = useState(true);
  const [viewError, setViewError] = useState("");
  const contentKey = JSON.stringify([scope, view, tagId, collectionId, gameId, view === "jobs" ? jobFilter : ""]);
  const [loadedKey, setLoadedKey] = useState("");
  const indexView = view === "collections" || view === "tags" || view === "games";
  const catalogReady = loadedCatalogScope === scope;
  const contentReady = indexView ? catalogReady : loadedKey === contentKey;
  const loading = indexView ? (catalogLoading && !catalogReady) : viewLoading;
  const error = indexView ? catalogError : viewError;
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [selected, setSelected] = useState(new Set<string>());
  const [selecting, setSelecting] = useState(false);
  const [selectingAll, setSelectingAll] = useState(false);
  const [viewer, setViewer] = useState<Asset | null>(null);
  const [viewerDirection, setViewerDirection] = useState<-1 | 0 | 1>(0);
  function openViewer(asset: Asset) {
    if (!viewer) window.history.pushState({ ...window.history.state, curioViewer: { id: asset.id, scope } }, "");
    setViewerDirection(0);
    setViewer(asset);
  }
  function closeViewer() {
    if (window.history.state?.curioViewer) window.history.back();
    else setViewer(null);
  }
  const [modal, setModal] = useState<Modal | null>(null);
  useEffect(() => { importer.setPanelOpen(modal?.type === "upload"); }, [modal?.type]);
  const [filterOpen, setFilterOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [toast, setToast] = useState<Toast | null>(null);
  const [toastBusy, setToastBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const folderPicker = useRef<HTMLInputElement>(null);
  const uploadResumeTarget = useRef<UploadTarget | undefined>(undefined);
  const downloadForm = useRef<HTMLFormElement>(null);
  const downloadFrame = useRef<HTMLIFrameElement>(null);
  const lastSelected = useRef<number>(-1);
  const pageToken = useRef(0);
  const selectionRequest = useRef<AbortController | null>(null);
  const galleryRequest = useRef<AbortController | null>(null);
  const loadMoreRequest = useRef<AbortController | null>(null);
  const groupControllers = useRef(new Map<string, AbortController>());
  const extraSelectionController = useRef<AbortController | null>(null);
  const assetsRef = useRef(assets); assetsRef.current = assets;
  const groupPagesRef = useRef(groupPages); groupPagesRef.current = groupPages;
  const extraAssetsRef = useRef(extraAssets); extraAssetsRef.current = extraAssets;
  const expandedGroupsRef = useRef(expandedGroups); expandedGroupsRef.current = expandedGroups;
  const loadMoreTarget = useRef<HTMLDivElement>(null);
  const selectionBar = useRef<HTMLDivElement>(null);
  const polling = useRef(false);
  const groupNameRevision = useRef(0);
  const uploadState = useSyncExternalStore(importer.subscribe, importer.snapshot);
  const uploads = uploadState.items.filter(item => item.displayScope === scope);
  const pendingUploads = uploads.filter(item => !["done", "duplicate"].includes(item.state)).length;
  const uploadLabel = uploadState.paused ? "收集已暂停" : uploads.some(item => ["waiting", "reading", "uploading", "verifying"].includes(item.state)) ? "正在收集素材" : uploads.some(item => item.state === "error") ? "收集需要处理" : "收集已暂停";
  const notify = (message: string, undo?: () => Promise<void>) => setToast({ message, undo });
  const changed = () => setRefresh(value => value + 1);
  function adoptCollectionLayout(value: CollectionGroupState) {
    if (value.revision < collectionLayoutRef.current.revision) return;
    collectionLayoutRef.current = value;
    setCollectionLayout(value);
  }
  const assetView = !["tags", "collections", "jobs", "games"].includes(view);
  const remoteSearch = assetView ? search : "";
  const hasMore = nextOffset !== null && nextOffset !== undefined && nextOffset < total;
  const canAutoLoadMore = assetView && contentReady && hasMore && !loading && !loadingMore && !loadMoreFailed && !error && !selectingAll && !busy && !modal && !viewer;
  const entries = collectionEntries(assets, collectionId && loadedGroupedCollection ? groups : [], groupPages);
  const galleryAssets = entries.flatMap(entry => entry.asset ? [entry.asset] : expandedGroups.has(entry.group.id) ? entry.items : []);
  const galleryIndices = new Map(galleryAssets.map((asset, index) => [asset.id, index]));
  const selectedAssets = [...new Map([...assets, ...Object.values(groupPages).flatMap(page => page.items), ...Object.values(extraAssets)].map(asset => [asset.id, asset])).values()].filter(asset => selected.has(asset.id));
  const selectionComplete = selectedAssets.length === selected.size;
  const selectedAreStarred = selectionComplete && selectedAssets.every(asset => asset.starred);
  const selectedSupportGames = selectionComplete && selectedAssets.every(supportsGameMedia);
  const groupedAssetIds = new Set(groups.flatMap(group => group.assetIds));
  const selectedUngroupedIds = [...selected].filter(id => !groupedAssetIds.has(id));
  const selectedInGroups = [...selected].some(id => groupedAssetIds.has(id));
  const allSelected = total > 0 && selected.size === total;
  const activeEntity = collectionId ? collections.find(item => item.id === collectionId) : tagId ? tags.find(item => item.id === tagId) : undefined;
  const activeGame = games.find(game => game.id === gameId);
  const uploadTargetLabel = view === "games" || view === "screenshots" ? activeGame ? `游戏截图 / ${gameLabel(activeGame)}` : "游戏截图：Steam 文件名自动分组，其他来源进入未指定游戏" : undefined;
  const title = activeGame ? gameLabel(activeGame) : gameId === "unassigned" ? "未指定游戏" : activeEntity?.name || (collectionId ? "收藏集" : tagId ? "标签" : viewLabels[view]);
  const activeFilters = Object.entries(filters).filter(([, value]) => value);
  const tagDragKey = `${scope}:${view}:${tagId}:${collectionId}:${gameId}:${viewer?.id || ""}:${modal?.type || ""}`;
  const tagBusy = busy || loading || selectingAll;
  const navigationKey = `${view}:${tagId}:${collectionId}:${gameId}`;
  const primaryIndicator = useSlidingIndicator<HTMLElement>(navigationKey);
  const secondaryIndicator = useSlidingIndicator<HTMLElement>(navigationKey);
  const kindIndicator = useSlidingIndicator(`${view}:${filters.kind}`);

  function cancelSelectAll() {
    selectionRequest.current?.abort();
    selectionRequest.current = null;
    setSelectingAll(false);
  }
  function exitSelection() {
    cancelSelectAll();
    setSelected(new Set()); setSelecting(false);
    lastSelected.current = -1;
  }
  function navigate(next: View, tag = "", collection = "", history: "push" | "replace" | "none" = "push", game = "") {
    const target = { view: next, tagId: tag, collectionId: collection, gameId: game };
    const path = navigationPath(target, base);
    if (history !== "none" && window.location.pathname !== path) {
      window.history[history === "replace" ? "replaceState" : "pushState"](null, "", path);
    }
    cancelSelectAll();
    if (collectionId !== collection) setExpandedGroups(new Set());
    if (next === "screenshots" && view !== "screenshots") { setSort("capturedNewest"); setFilters(previous => ({ ...previous, kind: "" })); }
    else if (next !== "screenshots" && view === "screenshots") setSort("newest");
    setNavigation(target); setSelected(new Set()); setSelecting(false); setSidebarOpen(false); setViewer(null);
  }
  const restoreNavigationEvent = useEffectEvent(() => {
    const preview = window.history.state?.curioViewer;
    if (preview && preview.scope === scope && window.location.pathname === navigationPath(navigation, base)) {
      const asset = galleryAssets.find(item => item.id === preview.id);
      if (asset) { setViewerDirection(0); setViewer(asset); return; }
    }
    if (viewer && !window.history.state?.curioViewer &&
      window.location.pathname === navigationPath(navigation, base)) {
      setViewer(null);
      return;
    }
    const target = readNavigation(window.location.pathname, base);
    navigate(target.view, target.tagId, target.collectionId, "none", target.gameId);
  });
  useEffect(() => {
    const restore = () => restoreNavigationEvent();
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);

  useEffect(() => {
    if (!viewer) return;
    const method = window.history.state?.curioViewer ? "replaceState" : "pushState";
    window.history[method]({ ...window.history.state, curioViewer: { id: viewer.id, scope } }, "");
    const position = galleryAssets.findIndex(item => item.id === viewer.id);
    const candidate = galleryAssets[position + 1];
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    if (viewer.kind === "video" || !candidate || candidate.kind !== "image" || document.hidden || !navigator.onLine || connection?.saveData || /(^|-)2g/.test(connection?.effectiveType || "")) return;
    const image = new window.Image();
    const timer = setTimeout(() => { image.src = candidate.previewUrl; }, 250);
    const stop = () => { if (document.hidden || !navigator.onLine) { clearTimeout(timer); image.src = ""; } };
    document.addEventListener("visibilitychange", stop); window.addEventListener("offline", stop);
    return () => { clearTimeout(timer); image.src = ""; document.removeEventListener("visibilitychange", stop); window.removeEventListener("offline", stop); };
  }, [viewer?.id, galleryAssets.length]);
  function abortGroupRequests() {
    for (const controller of groupControllers.current.values()) controller.abort();
    groupControllers.current.clear();
    extraSelectionController.current?.abort();
    extraSelectionController.current = null;
    setGroupLoading(new Set());
    setGroupErrors({});
  }
  function switchScope() {
    abortGroupRequests();
    navigate(view, "", "", "replace");
    setScope(value => value === "normal" ? "hidden" : "normal");
    setLoadedCatalogScope(""); setCatalogLoading(true); setCatalogError(""); setViewError("");
    setAssets([]); setGroups([]); setGroupPages({}); setExtraAssets({}); setInfo(undefined); setTags([]); setCollections([]); setGames([]); setJobs([]); setTotal(0); setNextOffset(null);
    setJobTotal(0); setJobNextOffset(null);
    setModal(null); setQuery(""); setFilters(emptyFilter); setFilterOpen(false); setToast(null);
  }
  const switchScopeEvent = useEffectEvent(switchScope);
  const selectionKeyEvent = useEffectEvent((event: KeyboardEvent) => {
    if (event.repeat || event.altKey || modal || viewer) return;
    if (event.key === "Escape" && document.querySelector(".tag-drag-ghost, .tag-action-menu, .group-action-menu, .collection-action-menu, .collection-index-action-menu, .collection-drag-preview, .group-name-input")) return;
    if (event.ctrlKey || event.metaKey) {
      if (event.key.toLowerCase() === "a" && !event.shiftKey && assetView && !isTextInput(event.target)) {
        event.preventDefault();
        void selectAll(false);
      }
      return;
    }
    if (event.key === "Escape") {
      if (sidebarOpen) { event.preventDefault(); setSidebarOpen(false); }
      else if (filterOpen) { event.preventDefault(); setFilterOpen(false); }
      else if (selecting || selected.size || selectingAll) { event.preventDefault(); exitSelection(); }
      else if (collectionId) { event.preventDefault(); navigate("collections"); }
      else if (gameId) { event.preventDefault(); navigate("games"); }
    }
  });
  useEffect(() => {
    let count = 0;
    let started = 0;
    let pending: ReturnType<typeof setTimeout> | undefined;
    const key = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) { count = 0; return; }
      selectionKeyEvent(event);
      if (event.ctrlKey || event.metaKey || event.altKey) { count = 0; return; }
      if (event.key === "Tab") event.preventDefault();
      if (event.repeat) return;
      const now = performance.now();
      if (event.key.toLowerCase() !== "q") { count = 0; return; }
      if (!count || now - started > 1500) { count = 0; started = now; }
      count++;
      if (count === 2) {
        count = 0;
        // Let native text input finish before clearing the previous scope's search.
        pending = setTimeout(() => switchScopeEvent(), 0);
      }
    };
    window.addEventListener("keydown", key, true);
    return () => { window.removeEventListener("keydown", key, true); clearTimeout(pending); };
  }, []);
  useEffect(() => {
    if (!toast || toastBusy) return;
    const timer = setTimeout(() => setToast(null), toast.undo ? 8000 : 4500);
    return () => clearTimeout(timer);
  }, [toast, toastBusy]);
  useEffect(() => {
    const element = selectionBar.current;
    if (!element) return;
    const update = () => document.documentElement.style.setProperty("--selection-height", `${element.getBoundingClientRect().height}px`);
    const observer = new ResizeObserver(update);
    observer.observe(element); update();
    return () => { observer.disconnect(); document.documentElement.style.removeProperty("--selection-height"); };
  }, [assetView, selecting, !!selected.size]);
  function downloadSelected() {
    if (!selected.size || selected.size > 2000) return;
    downloadForm.current?.submit();
    notify("已请求打包下载，请留意浏览器下载列表");
  }
  function downloadLoaded() {
    try {
      const body = downloadFrame.current?.contentDocument?.body?.textContent?.trim();
      if (!body) return;
      const result = JSON.parse(body);
      if (result.error) notify(result.error);
    } catch { notify("下载请求未成功，请检查登录状态后重试"); }
  }
  async function undoToast() {
    if (!toast?.undo || toastBusy || busy) return;
    setToastBusy(true); setBusy(true);
    try { await toast.undo(); }
    catch (error) { notify(error instanceof Error ? error.message : String(error)); }
    finally { setToastBusy(false); setBusy(false); }
  }
  function currentUploadTarget(): UploadTarget {
    return { scope, tagIds: tagId ? [tagId] : [], collectionIds: collectionId ? [collectionId] : [], gameId: gameId === "unassigned" ? "" : gameId, screenshot: view === "screenshots" || view === "games" };
  }
  function receiveFiles(files: File[], target = currentUploadTarget(), useFileTime = true) {
    const skipped = importer.addFiles(files, target.scope, target.tagIds, target.collectionIds, target.gameId, target.screenshot, target.expectedHash, target.displayScope, useFileTime);
    setModal({ type: "upload" });
    if (skipped) notify(`已跳过 ${skipped} 个空文件或不支持的文件`);
  }
  function pickUpload(session?: UploadSession) {
    uploadResumeTarget.current = session ? {
      scope: session.scope || scope, displayScope: scope, tagIds: session.tagIds || [], collectionIds: session.collectionIds || [],
      gameId: session.gameId || "", screenshot: !!session.screenshot, expectedHash: session.id
    } : undefined;
    picker.current?.click();
  }
  async function openImportedAsset(id: string, existingHidden?: boolean, trashed?: boolean) {
    let targetScope: Scope = existingHidden === undefined ? scope : existingHidden ? "hidden" : "normal";
    try {
      let asset: Asset;
      try { asset = await api<Asset>(scoped(`assets/${id}`, targetScope)); }
      catch (error) {
        if (!(error instanceof ApiError) || error.status !== 404) throw error;
        targetScope = targetScope === "normal" ? "hidden" : "normal";
        asset = await api<Asset>(scoped(`assets/${id}`, targetScope));
      }
      if (targetScope !== scope) switchScope();
      navigate(trashed || asset.trashedAt ? "trash" : asset.screenshot ? "screenshots" : "all");
      setQuery(""); setFilters(emptyFilter); setModal(null);
      openViewer(asset);
    } catch (error) { notify(error instanceof Error ? error.message : String(error)); }
  }
  const receiveFilesEvent = useEffectEvent(receiveFiles);
  const dropTargetEvent = useEffectEvent(currentUploadTarget);
  useEffect(() => {
    let depth = 0;
    let internalDrag = false;
    const resetDrag = () => { depth = 0; setDragging(false); };
    // Browsers can expose page images as files during a native drag.
    const end = () => { internalDrag = false; resetDrag(); };
    const start = (event: DragEvent) => {
      internalDrag = true; resetDrag();
      // Canceled dragstarts never emit dragend; inspect cancellation after target handlers.
      queueMicrotask(() => { if (event.defaultPrevented) end(); });
    };
    const enter = (event: DragEvent) => { if (!internalDrag && event.dataTransfer?.types.includes("Files")) { event.preventDefault(); depth++; setDragging(true); } };
    const over = (event: DragEvent) => { if (event.dataTransfer?.types.includes("Files")) { event.preventDefault(); event.dataTransfer.dropEffect = internalDrag ? "none" : "copy"; } };
    const leave = (event: DragEvent) => { if (event.dataTransfer?.types.includes("Files")) { depth = Math.max(0, depth - 1); if (!depth) setDragging(false); } };
    const drop = async (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault(); resetDrag();
      if (internalDrag) return;
      const target = dropTargetEvent();
      const items = Array.from(event.dataTransfer.items);
      const entries = items.map(item => item.webkitGetAsEntry?.()).filter((entry): entry is FileSystemEntry => !!entry);
      if (entries.some(entry => entry.isDirectory)) {
        const files: File[] = [];
        const walk = async (entry: FileSystemEntry, prefix: string) => {
          if (entry.isFile) {
            const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
            Object.defineProperty(file, "webkitRelativePath", { value: prefix + file.name }); files.push(file);
          } else {
            const reader = (entry as FileSystemDirectoryEntry).createReader();
            while (true) {
              const children = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
              if (!children.length) break;
              for (const child of children) await walk(child, `${prefix}${entry.name}/`);
            }
          }
        };
        try { for (const entry of entries) await walk(entry, ""); receiveFilesEvent(files, target); }
        catch (error) { notify(error instanceof Error ? error.message : "文件夹读取失败"); }
      } else receiveFilesEvent(Array.from(event.dataTransfer.files), target);
    };
    const paste = (event: ClipboardEvent) => { if (event.clipboardData?.files.length) { event.preventDefault(); receiveFilesEvent(Array.from(event.clipboardData.files), undefined, false); } };
    window.addEventListener("dragstart", start, true); window.addEventListener("dragend", end); window.addEventListener("dragenter", enter); window.addEventListener("dragover", over); window.addEventListener("dragleave", leave); window.addEventListener("drop", drop); window.addEventListener("paste", paste);
    return () => { window.removeEventListener("dragstart", start, true); window.removeEventListener("dragend", end); window.removeEventListener("dragenter", enter); window.removeEventListener("dragover", over); window.removeEventListener("dragleave", leave); window.removeEventListener("drop", drop); window.removeEventListener("paste", paste); };
  }, []);
  useEffect(() => {
    window.addEventListener("curio-library-changed", changed);
    return () => window.removeEventListener("curio-library-changed", changed);
  }, []);
  function assetPath(offset = 0, limit = 100, grouped = groupedCollection) {
    const params = new URLSearchParams({ scope, limit: String(limit), offset: String(offset), sort });
    if (search.trim()) params.set("q", search.trim());
    if (tagId) params.set("tag", tagId);
    if (collectionId) { params.set("collection", collectionId); if (grouped) params.set("grouped", "1"); }
    if (view === "starred") params.set("starred", "1");
    if (view === "inbox") params.set("unorganized", "1");
    if (view === "trash") params.set("trash", "1");
    if (view === "screenshots") params.set("screenshot", "1");
    else if (view === "all" && !tagId && !collectionId) params.set("allMaterials", "1");
    if (gameId) params.set("game", gameId);
    for (const [key, value] of Object.entries(filters)) if (value) params.set(key, key === "minSize" || key === "maxSize" ? String(Number(value) * 1024 * 1024) : value);
    return `assets?${params}`;
  }
  function groupsPath() { return assetPath().replace("assets?", `collections/${collectionId}/groups?`); }
  function jobsPath(offset = 0, limit = 120) {
    const params = new URLSearchParams({ scope, offset: String(offset), limit: String(limit) });
    if (jobFilter !== "all") params.set("status", jobFilter);
    return `jobs?${params}`;
  }
  async function loadJobPages(signal: AbortSignal) {
    const wanted = Math.max(120, jobs.length);
    let page = await api<JobPage>(jobsPath(0, Math.min(240, wanted)), undefined, undefined, signal);
    const items = [...page.items];
    while (items.length < wanted && page.nextOffset != null) {
      page = await api<JobPage>(jobsPath(page.nextOffset, Math.min(240, wanted - items.length)), undefined, undefined, signal);
      if (!page.items.length) break;
      items.push(...page.items);
    }
    return { ...page, items };
  }
  async function loadPages(signal: AbortSignal) {
    const wanted = Math.max(100, assets.length);
    // Group anchors can put selected ordinary media beyond the next flat page.
    const required = new Set(contentReady && groupedCollection !== loadedGroupedCollection ? selectedUngroupedIds : []);
    let page = await api<AssetPage>(assetPath(0, Math.min(240, wanted)), undefined, undefined, signal);
    const items = [...page.items];
    for (const asset of items) required.delete(asset.id);
    while ((items.length < wanted || required.size) && page.nextOffset !== null && page.nextOffset !== undefined) {
      const limit = items.length < wanted ? Math.min(240, wanted - items.length) : 100;
      page = await api<AssetPage>(assetPath(page.nextOffset, limit), undefined, undefined, signal);
      if (!page.items.length) break;
      items.push(...page.items);
      for (const asset of page.items) required.delete(asset.id);
    }
    return { ...page, items };
  }
  async function refreshExpandedGroups(groupList: MediaGroup[], baseAssets: Asset[], signal: AbortSignal) {
    const open = groupList.filter(group => expandedGroupsRef.current.has(group.id));
    if (!open.length) return {} as Record<string, AssetPage>;
    const known = new Map(baseAssets.map(asset => [asset.id, asset]));
    const path = assetPath();
    const entries = await Promise.all(open.map(async group => {
      const previous = groupPagesRef.current[group.id]?.items.length || 0;
      const limit = Math.min(group.assetIds.length, Math.max(GROUP_PAGE_SIZE, previous));
      const slice = await loadGroupSlice(group, known, path, 0, limit, signal);
      return [group.id, slice] as const;
    }));
    return Object.fromEntries(entries);
  }
  async function loadGroupMembers(group: MediaGroup, offset = 0) {
    const token = pageToken.current;
    const path = assetPath();
    groupControllers.current.get(group.id)?.abort();
    const controller = new AbortController();
    groupControllers.current.set(group.id, controller);
    setGroupLoading(previous => new Set(previous).add(group.id));
    setGroupErrors(previous => {
      if (!(group.id in previous)) return previous;
      const next = { ...previous };
      delete next[group.id];
      return next;
    });
    const known = new Map<string, Asset>();
    for (const asset of assetsRef.current) known.set(asset.id, asset);
    for (const asset of Object.values(extraAssetsRef.current)) known.set(asset.id, asset);
    for (const asset of groupPagesRef.current[group.id]?.items || []) known.set(asset.id, asset);
    try {
      const slice = await loadGroupSlice(group, known, path, offset, GROUP_PAGE_SIZE, controller.signal);
      if (controller.signal.aborted || token !== pageToken.current) return;
      setGroupPages(previous => {
        if (offset === 0 || !previous[group.id]) return { ...previous, [group.id]: slice };
        const merged = new Map(previous[group.id].items.map(item => [item.id, item]));
        for (const item of slice.items) merged.set(item.id, item);
        const items = group.assetIds.map(id => merged.get(id)).filter((item): item is Asset => !!item);
        return { ...previous, [group.id]: { items, total: slice.total, nextOffset: slice.nextOffset } };
      });
    } catch (error) {
      if (!controller.signal.aborted && token === pageToken.current) {
        setGroupErrors(previous => ({ ...previous, [group.id]: error instanceof Error ? error.message : String(error) }));
      }
    } finally {
      if (groupControllers.current.get(group.id) === controller) groupControllers.current.delete(group.id);
      setGroupLoading(previous => {
        if (!previous.has(group.id)) return previous;
        const next = new Set(previous);
        next.delete(group.id);
        return next;
      });
    }
  }
  async function reloadGallery(signal: AbortSignal, token: number) {
    abortGroupRequests();
    const [content, groupList] = await Promise.all([
      loadPages(signal),
      collectionId && groupedCollection ? api<{ items: MediaGroup[] }>(groupsPath(), undefined, undefined, signal) : Promise.resolve({ items: [] })
    ]);
    const prepared = await refreshExpandedGroups(groupList.items, content.items, signal);
    if (signal.aborted || token !== pageToken.current) return;
    setAssets(content.items); setTotal(content.total); setNextOffset(content.nextOffset);
    setGroups(groupList.items); setGroupPages(prepared); setExtraAssets({});
    setLoadedGroupedCollection(groupedCollection);
    const available = new Set([...content.items.map(asset => asset.id), ...groupList.items.flatMap(group => group.assetIds)]);
    setSelected(previous => new Set([...previous].filter(id => available.has(id))));
    lastSelected.current = -1;
  }
  // Effect A: Global catalog state (sidebar counts, tags, collections, games, index layout).
  useEffect(() => {
    const controller = new AbortController();
    const layoutEpoch = collectionLayoutEpoch.current;
    setCatalogLoading(true); setCatalogError("");
    const loadCatalog = async () => {
      try {
        const [information, tagList, collectionList, gameList, layout] = await Promise.all([
          api<Info>(scoped("info", scope), undefined, undefined, controller.signal),
          api<{ items: Entity[] }>(scoped("tags", scope), undefined, undefined, controller.signal),
          api<{ items: Entity[] }>(scoped("collections", scope), undefined, undefined, controller.signal),
          api<{ items: Game[] }>(scoped("games", scope), undefined, undefined, controller.signal),
          api<CollectionGroupState>("collection-groups", undefined, undefined, controller.signal)
        ]);
        if (controller.signal.aborted) return;
        setInfo(information); setTags(tagList.items || []);
        if (layoutEpoch === collectionLayoutEpoch.current) setCollections(collectionList.items || []);
        if (layout && layoutEpoch === collectionLayoutEpoch.current && !collectionLayoutSaving.current) adoptCollectionLayout(layout);
        setGames(gameList.items);
        setLoadedCatalogScope(scope);
      } catch (error) {
        if (!controller.signal.aborted) setCatalogError(error instanceof Error ? error.message : String(error));
      } finally {
        if (!controller.signal.aborted) setCatalogLoading(false);
      }
    };
    void loadCatalog();
    return () => controller.abort();
  }, [scope, refresh]);
  // Silently refresh index views only when navigating into them while the catalog is already loaded.
  const lastIndexViewRef = useRef<View>(view);
  useEffect(() => {
    const entered = lastIndexViewRef.current !== view;
    lastIndexViewRef.current = view;
    if (!entered || !indexView || !catalogReady) return;
    const controller = new AbortController();
    const layoutEpoch = collectionLayoutEpoch.current;
    const syncIndex = async () => {
      try {
        if (view === "collections") {
          const [collectionList, layout] = await Promise.all([
            api<{ items: Entity[] }>(scoped("collections", scope), undefined, undefined, controller.signal),
            api<CollectionGroupState>("collection-groups", undefined, undefined, controller.signal)
          ]);
          if (controller.signal.aborted) return;
          if (layoutEpoch === collectionLayoutEpoch.current) setCollections(collectionList.items || []);
          if (layout && layoutEpoch === collectionLayoutEpoch.current && !collectionLayoutSaving.current) adoptCollectionLayout(layout);
        } else if (view === "tags") {
          const tagList = await api<{ items: Entity[] }>(scoped("tags", scope), undefined, undefined, controller.signal);
          if (!controller.signal.aborted) setTags(tagList.items || []);
        } else if (view === "games") {
          const gameList = await api<{ items: Game[] }>(scoped("games", scope), undefined, undefined, controller.signal);
          if (!controller.signal.aborted) setGames(gameList.items);
        }
      } catch { /* Keep the already-loaded index visible if background sync fails. */ }
    };
    void syncIndex();
    return () => controller.abort();
  }, [scope, view, catalogReady]);
  // Effect B: Active view content (assets/groups or jobs), decoupled from catalog metadata.
  useEffect(() => {
    const controller = new AbortController();
    loadMoreRequest.current?.abort(); loadMoreRequest.current = null;
    if (galleryRequest.current) {
      galleryRequest.current.abort(); galleryRequest.current = null; setBusy(false);
    }
    abortGroupRequests();
    setGroupFormation(undefined);
    cancelSelectAll();
    pageToken.current++;
    lastSelected.current = -1;
    setLoadingMore(false); setLoadMoreFailed(false);
    if (indexView) {
      setViewLoading(false); setViewError("");
      return () => { controller.abort(); selectionRequest.current?.abort(); galleryRequest.current?.abort(); loadMoreRequest.current?.abort(); };
    }
    setViewLoading(true); setViewError("");
    const load = async () => {
      try {
        const [assetContent, jobContent, groupList] = await Promise.all([
          assetView ? loadPages(controller.signal) : Promise.resolve(null),
          view === "jobs" ? loadJobPages(controller.signal) : Promise.resolve(null),
          collectionId && groupedCollection ? api<{ items: MediaGroup[] }>(groupsPath(), undefined, undefined, controller.signal) : Promise.resolve({ items: [] })
        ]);
        const prepared = assetContent && collectionId && groupedCollection
          ? await refreshExpandedGroups(groupList.items, assetContent.items, controller.signal)
          : {};
        if (controller.signal.aborted) return;
        setLoadedKey(contentKey);
        setGroups(groupList.items);
        setGroupPages(prepared);
        setExtraAssets({});
        // Keep the previous layout until its replacement has matching pagination.
        setLoadedGroupedCollection(groupedCollection);
        if (assetContent) {
          setAssets(assetContent.items); setTotal(assetContent.total); setNextOffset(assetContent.nextOffset);
          const available = new Set([...assetContent.items.map(asset => asset.id), ...groupList.items.flatMap(group => group.assetIds)]);
          setSelected(previous => new Set([...previous].filter(id => available.has(id))));
        }
        if (jobContent) { setJobs(jobContent.items); setJobTotal(jobContent.total); setJobNextOffset(jobContent.nextOffset); }
        if (viewer) {
          try { const current = await api<Asset>(scoped(`assets/${viewer.id}`, scope), undefined, undefined, controller.signal); if (!controller.signal.aborted) setViewer(current); }
          catch { if (!controller.signal.aborted) setViewer(null); }
        }
      } catch (error) { if (!controller.signal.aborted) setViewError(error instanceof Error ? error.message : String(error)); }
      finally { if (!controller.signal.aborted) setViewLoading(false); }
    };
    void load();
    return () => {
      controller.abort();
      for (const item of groupControllers.current.values()) item.abort();
      groupControllers.current.clear();
      extraSelectionController.current?.abort();
      extraSelectionController.current = null;
      selectionRequest.current?.abort(); galleryRequest.current?.abort(); loadMoreRequest.current?.abort();
    };
  }, [scope, view, tagId, collectionId, gameId, groupedCollection, remoteSearch, filters, sort, jobFilter, refresh]);
  const loadGroupEvent = useEffectEvent((group: MediaGroup) => void loadGroupMembers(group, 0));
  useEffect(() => {
    if (!contentReady || !collectionId || !loadedGroupedCollection || viewLoading) return;
    for (const id of expandedGroups) {
      if (groupPages[id] || groupLoading.has(id) || groupErrors[id]) continue;
      const group = groups.find(item => item.id === id);
      if (group) loadGroupEvent(group);
    }
  }, [contentReady, collectionId, loadedGroupedCollection, viewLoading, expandedGroups, groups, groupPages, groupLoading, groupErrors]);
  const knownAssetIds = new Set([...assets.map(asset => asset.id), ...Object.values(groupPages).flatMap(page => page.items.map(asset => asset.id)), ...Object.keys(extraAssets)]);
  const missingSelectedKey = contentReady && !selectingAll && selected.size
    ? [...selected].filter(id => !knownAssetIds.has(id)).sort().join(",")
    : "";
  const loadSelectedEvent = useEffectEvent((ids: string[], signal: AbortSignal) => loadAssetIds(ids, assetPath(), signal));
  useEffect(() => {
    extraSelectionController.current?.abort();
    extraSelectionController.current = null;
    if (!missingSelectedKey) return;
    const ids = missingSelectedKey.split(",");
    const controller = new AbortController();
    extraSelectionController.current = controller;
    const token = pageToken.current;
    void loadSelectedEvent(ids, controller.signal).then(fetched => {
      if (controller.signal.aborted || token !== pageToken.current) return;
      setExtraAssets(previous => {
        const next = { ...previous };
        for (const item of fetched) next[item.id] = item;
        return next;
      });
    }).catch(() => {});
    return () => {
      controller.abort();
      if (extraSelectionController.current === controller) extraSelectionController.current = null;
    };
  }, [missingSelectedKey]);
  const poll = useEffectEvent(async () => {
    if (polling.current || galleryRequest.current || collectionLayoutSaving.current || (view === "jobs" && loadingMore)) return;
    polling.current = true;
    const token = pageToken.current;
    const nameRevision = groupNameRevision.current;
    const layoutEpoch = collectionLayoutEpoch.current;
    const polledIds = [...new Set([...assets, ...Object.values(groupPages).flatMap(page => page.items), ...Object.values(extraAssets)].map(asset => asset.id))].slice(0, 2000);
    const signal = AbortSignal.timeout(15000);
    try {
      const [information, tagList, collectionList, assetContent, jobContent, currentViewer, groupList, gameList, layout] = await Promise.all([
        api<Info>(scoped("info", scope), undefined, undefined, signal),
        api<{ items: Entity[] }>(scoped("tags", scope), undefined, undefined, signal),
        api<{ items: Entity[] }>(scoped("collections", scope), undefined, undefined, signal),
        assetView && polledIds.length ? loadAssetIds(polledIds, assetPath(), signal) : Promise.resolve(null),
        view === "jobs" ? loadJobPages(signal) : Promise.resolve(null),
        viewer ? api<Asset>(scoped(`assets/${viewer.id}`, scope), undefined, undefined, signal).catch(() => null) : Promise.resolve(null),
        collectionId && groupedCollection ? api<{ items: MediaGroup[] }>(groupsPath(), undefined, undefined, signal) : Promise.resolve({ items: [] }),
        api<{ items: Game[] }>(scoped("games", scope), undefined, undefined, signal),
        api<CollectionGroupState>("collection-groups", undefined, undefined, signal)
      ]);
      if (token !== pageToken.current || nameRevision !== groupNameRevision.current || layoutEpoch !== collectionLayoutEpoch.current) return;
      setInfo(information); setTags(tagList.items || []); setCollections(collectionList.items || []);
      if (layout && !collectionLayoutSaving.current) adoptCollectionLayout(layout);
      setGames(gameList.items);
      setGroups(groupList.items);
      if (assetContent) {
        const updated = new Map(assetContent.map(item => [item.id, item]));
        const polled = new Set(polledIds);
        setAssets(previous => previous.filter(asset => !polled.has(asset.id) || updated.has(asset.id)).map(asset => updated.get(asset.id) || asset));
        setSelected(previous => new Set([...previous].filter(id => !polled.has(id) || updated.has(id))));
        setExtraAssets(previous => {
          if (!Object.keys(previous).length) return previous;
          const next: Record<string, Asset> = {};
          for (const [id, item] of Object.entries(previous)) {
            if (!polled.has(id)) next[id] = item;
            else if (updated.has(id)) next[id] = updated.get(id)!;
          }
          return next;
        });
        setGroupPages(previous => {
          const validGroups = new Map(groupList.items.map(group => [group.id, group]));
          const next: Record<string, AssetPage> = {};
          for (const [id, page] of Object.entries(previous)) {
            const group = validGroups.get(id);
            if (!group) continue;
            const byId = new Map(page.items.map(item => [item.id, updated.get(item.id) || item]));
            const items = group.assetIds.map(assetId => byId.get(assetId)).filter((item): item is Asset => !!item && (!polled.has(item.id) || updated.has(item.id)));
            next[id] = { items, total: group.assetIds.length, nextOffset: items.length < group.assetIds.length ? items.length : null };
          }
          return next;
        });
      }
      if (jobContent) { setJobs(jobContent.items); setJobTotal(jobContent.total); setJobNextOffset(jobContent.nextOffset); }
      if (viewer) setViewer(currentViewer);
    } catch { /* The normal refresh action remains available after a transient poll failure. */ }
    finally { polling.current = false; }
  });
  useEffect(() => {
    if (!info?.queued) return;
    const timer = setInterval(() => void poll(), 5000);
    return () => clearInterval(timer);
  }, [info?.queued]);
  async function loadMore() {
    if (!contentReady || !hasMore || nextOffset === null || loading || error || loadingMore || loadMoreRequest.current || selectingAll || busy) return;
    const controller = new AbortController();
    loadMoreRequest.current = controller;
    setLoadingMore(true); setLoadMoreFailed(false);
    const token = pageToken.current;
    try {
      const result = await api<AssetPage>(assetPath(nextOffset), undefined, undefined, controller.signal);
      if (controller.signal.aborted || token !== pageToken.current) return;
      setAssets(previous => [...previous, ...result.items.filter(item => !previous.some(asset => asset.id === item.id))]);
      setNextOffset(result.nextOffset); setTotal(result.total);
    } catch (error) {
      if (!controller.signal.aborted && token === pageToken.current) {
        setLoadMoreFailed(true);
        notify(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (loadMoreRequest.current === controller) loadMoreRequest.current = null;
      if (token === pageToken.current) setLoadingMore(false);
    }
  }
  async function loadMoreJobs() {
    if (view !== "jobs" || !contentReady || jobNextOffset === null || loading || error || loadingMore || loadMoreRequest.current) return;
    const controller = new AbortController();
    loadMoreRequest.current = controller;
    setLoadingMore(true);
    // Supersede a pending poll that only fetched the previously loaded pages.
    const token = ++pageToken.current;
    try {
      const page = await api<JobPage>(jobsPath(jobNextOffset), undefined, undefined, controller.signal);
      if (controller.signal.aborted || token !== pageToken.current) return;
      setJobs(previous => [...previous, ...page.items.filter(item => !previous.some(job => job.id === item.id))]);
      setJobTotal(page.total); setJobNextOffset(page.nextOffset);
    } catch (error) {
      if (!controller.signal.aborted) notify(error instanceof Error ? error.message : String(error));
    } finally {
      if (loadMoreRequest.current === controller) loadMoreRequest.current = null;
      if (token === pageToken.current) setLoadingMore(false);
    }
  }
  const loadMoreEvent = useEffectEvent(loadMore);
  const loadMoreGroupEvent = useEffectEvent((group: MediaGroup, offset: number) => void loadGroupMembers(group, offset));
  useEffect(() => {
    if (!viewer) return;
    const position = galleryAssets.findIndex(item => item.id === viewer.id);
    if (position >= 0 && !loadedGroupedCollection && position >= galleryAssets.length - 5 && !loadMoreFailed) void loadMoreEvent();
    if (loadedGroupedCollection) {
      for (const group of groups) {
        if (!expandedGroups.has(group.id) || groupLoading.has(group.id) || groupErrors[group.id]) continue;
        const page = groupPages[group.id];
        if (!page || page.nextOffset == null) continue;
        const idx = page.items.findIndex(item => item.id === viewer.id);
        if (idx >= 0 && idx >= page.items.length - 5) {
          loadMoreGroupEvent(group, page.nextOffset);
          break;
        }
      }
    }
  }, [viewer?.id, galleryAssets.length, nextOffset, loadMoreFailed, loadedGroupedCollection, groups, expandedGroups, groupPages, groupLoading, groupErrors]);
  useEffect(() => {
    const target = loadMoreTarget.current;
    if (!canAutoLoadMore || !target) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) void loadMoreEvent();
    }, { rootMargin: "0px 0px 100px 0px" });
    observer.observe(target);
    return () => observer.disconnect();
  }, [canAutoLoadMore, nextOffset, contentKey]);
  function toggleCollectionGroups() {
    if (busy || loading || loadingMore || selectingAll || !contentReady) return;
    const next = new Set(flatCollections);
    if (next.has(collectionId)) next.delete(collectionId); else next.add(collectionId);
    lastSelected.current = -1;
    setGroupFormation(undefined);
    setViewLoading(true);
    setFlatCollections(next);
    try { localStorage.setItem("curio:flat-collections", JSON.stringify([...next])); } catch { /* storage unavailable */ }
  }
  function toggleGroup(group: MediaGroup) {
    lastSelected.current = -1;
    setExpandedGroups(previous => { const next = new Set(previous); if (next.has(group.id)) next.delete(group.id); else next.add(group.id); return next; });
  }
  function selectGroup(group: MediaGroup) {
    if (busy || loading || selectingAll) return;
    if (group.assetIds.length > 2000) { notify("每次最多选择 2000 项，请展开后选择部分素材"); return; }
    cancelSelectAll();
    setSelecting(true);
    lastSelected.current = -1;
    if (group.assetIds.every(id => selected.has(id))) {
      setSelected(previous => new Set([...previous].filter(id => !group.assetIds.includes(id))));
      return;
    }
    if (new Set([...selected, ...group.assetIds]).size > 2000) { notify("每次最多选择 2000 项"); return; }
    // Missing metadata for collapsed group members is hydrated on demand by the selection effect.
    setSelected(previous => new Set([...previous, ...group.assetIds]));
  }
  async function editGroup(group: MediaGroup | null, action: "create" | "add" | "remove" | "dissolve", name?: string, createIds?: string[]) {
    if (busy || loading || selectingAll) return;
    const ids = action === "create" ? createIds ?? selectedUngroupedIds : [...selected];
    if (action !== "dissolve" && (!ids.length || ids.length > 2000)) return;
    if (action === "create" && ids.length < 2) return;
    const controller = new AbortController();
    galleryRequest.current = controller;
    const token = ++pageToken.current;
    setLoadingMore(false);
    setBusy(true);
    let saved = false;
    try {
      const path = `collections/${collectionId}/groups${group ? `/${group.id}` : ""}`;
      const body = action === "create" ? { ids, name } : action === "add" ? { addIds: ids } : action === "remove" ? { removeIds: ids } : undefined;
      const result = await api<{ id?: string }>(scoped(path, scope), body, action === "create" ? "POST" : action === "dissolve" ? "DELETE" : "PATCH");
      saved = true;
      if (controller.signal.aborted || token !== pageToken.current) return;
      if (action === "create") setModal(null);
      // Group edits change gallery placement, not memberships or library counters.
      await reloadGallery(controller.signal, token);
      if (controller.signal.aborted || token !== pageToken.current) return;
      exitSelection();
      if (action === "create" && result.id) {
        const id = result.id;
        setExpandedGroups(previous => { const next = new Set(previous); next.delete(id); return next; });
        setGroupFormation({ id, assetIds: ids });
      } else if (action === "add") {
        setExpandedGroups(previous => new Set(previous).add(group!.id));
      }
      notify(({ create: "已组成一组", add: "已加入这组", remove: "已移出分组，素材仍在收藏集中", dissolve: "分组已解散，全部素材已保留" })[action]);
    } catch (error) {
      if (action === "create" && !saved) throw error;
      if (!controller.signal.aborted && token === pageToken.current) {
        if (saved) exitSelection();
        notify(saved ? "分组已保存，界面同步失败，请点击刷新" : error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (galleryRequest.current === controller) { galleryRequest.current = null; setBusy(false); }
    }
  }
  async function saveGroupName(group: MediaGroup, name: string) {
    const token = pageToken.current;
    groupNameRevision.current++;
    try {
      await api(scoped(`collections/${collectionId}/groups/${group.id}`, scope), { name }, "PATCH");
      if (token !== pageToken.current) return false;
      setGroups(previous => previous.map(item => item.id === group.id ? { ...item, name } : item));
      return true;
    } finally {
      // In-flight polling must not restore a name captured before this save.
      groupNameRevision.current++;
    }
  }
  async function renameGroup(group: MediaGroup, name: string) {
    if (!await saveGroupName(group, name)) return;
    setModal(null);
    notify(name ? "分组名称已保存" : "已清除分组名称");
  }
  async function selectAll(toggle = true) {
    if (loading || loadingMore || selectingAll || busy || !total || error) return;
    if (allSelected) { if (toggle) setSelected(new Set()); else setSelecting(true); return; }
    if (total > 2000) { notify("每次最多选择 2000 项，请缩小筛选范围后全选"); return; }
    const controller = new AbortController();
    selectionRequest.current = controller;
    const token = pageToken.current;
    setSelecting(true);
    setSelectingAll(true);
    try {
      const items: Asset[] = [];
      let offset = 0;
      let page: AssetPage;
      do {
        page = await api<AssetPage>(assetPath(offset, 240, false), undefined, undefined, controller.signal);
        if (controller.signal.aborted || token !== pageToken.current) return;
        if (page.total > 2000) throw new Error("每次最多选择 2000 项，请缩小筛选范围后全选");
        items.push(...page.items);
        offset = page.nextOffset ?? 0;
      } while (page.nextOffset != null);
      setAssets(items); setTotal(page.total); setNextOffset(null);
      setSelecting(true); setSelected(new Set(items.map(asset => asset.id)));
      lastSelected.current = -1;
    } catch (error) {
      if (!controller.signal.aborted && token === pageToken.current) notify(error instanceof Error ? error.message : String(error));
    } finally {
      if (selectionRequest.current === controller) { selectionRequest.current = null; setSelectingAll(false); }
    }
  }
  async function patch(ids: string[], value: Patch, message: string) {
    if (busy || !ids.length) return;
    setBusy(true);
    try { await api(scoped("assets", scope), { ids, ...value }, "PATCH"); setSelected(new Set()); changed(); notify(message); }
    catch (error) { notify(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }
  async function changeTag(assetId: string, tag: Entity, remove: boolean) {
    if (tagBusy) return;
    const asset = [...assets, ...Object.values(groupPages).flatMap(page => page.items), ...(viewer ? [viewer] : [])].find(item => item.id === assetId);
    if (!remove && asset?.tags.some(item => item.id === tag.id)) { notify(`已有标签“${tag.name}”`); return; }
    const controller = new AbortController();
    galleryRequest.current = controller;
    const token = ++pageToken.current;
    setLoadingMore(false);
    setBusy(true);
    let saved = false;
    try {
      const updated = await api<Asset>(scoped(`assets/${assetId}`, scope), remove ? { removeTagIds: [tag.id] } : { addTagIds: [tag.id] }, "PATCH");
      saved = true;
      if (controller.signal.aborted || token !== pageToken.current) return;
      const replace = (items: Asset[]) => items.map(item => item.id === updated.id ? updated : item);
      setAssets(replace);
      setGroupPages(previous => Object.fromEntries(Object.entries(previous).map(([id, page]) => [id, { ...page, items: replace(page.items) }])));
      setExtraAssets(previous => updated.id in previous ? { ...previous, [updated.id]: updated } : previous);
      const sameScope = updated.effectiveHidden === (scope === "hidden");
      setViewer(previous => previous?.id === updated.id ? sameScope ? updated : null : previous);
      if (!remove) setSidebarOpen(false);
      // Tags affect gallery membership only through visibility, inbox or tag/search filters.
      const affectsFilter = !sameScope || view === "inbox" || !!search.trim() || (!!tagId && !updated.tags.some(item => item.id === tagId));
      const [information, tagList, collectionList] = await Promise.all([
        api<Info>(scoped("info", scope), undefined, undefined, controller.signal),
        api<{ items: Entity[] }>(scoped("tags", scope), undefined, undefined, controller.signal),
        api<{ items: Entity[] }>(scoped("collections", scope), undefined, undefined, controller.signal),
        affectsFilter ? reloadGallery(controller.signal, token) : Promise.resolve()
      ]);
      if (controller.signal.aborted || token !== pageToken.current) return;
      setInfo(information); setTags(tagList.items || []); setCollections(collectionList.items || []);
      const undoScope: Scope = updated.effectiveHidden ? "hidden" : "normal";
      notify(`${remove ? "已移除" : "已添加"}标签“${tag.name}”`, async () => {
        await api(scoped(`assets/${assetId}`, undoScope), remove ? { addTagIds: [tag.id] } : { removeTagIds: [tag.id] }, "PATCH");
        changed(); notify("已撤销标签变更");
      });
    } catch (error) {
      if (!controller.signal.aborted && token === pageToken.current) notify(saved ? "标签已保存，界面同步失败，请点击刷新" : error instanceof Error ? error.message : String(error));
    } finally {
      if (galleryRequest.current === controller) { galleryRequest.current = null; setBusy(false); }
    }
  }
  async function toggleCollectionPreference(collection: Entity, field: "pinned" | "excludeFromAll") {
    if (busy || loading) return;
    const controller = new AbortController();
    galleryRequest.current = controller;
    const token = ++pageToken.current;
    setBusy(true);
    let saved = false;
    try {
      const updated = await api<Entity>(scoped(`collections/${collection.id}`, scope), { [field]: !collection[field] }, "PATCH", controller.signal);
      saved = true;
      if (controller.signal.aborted || token !== pageToken.current) return;
      setCollections(previous => previous.map(item => item.id === updated.id ? updated : item));
      if (field === "excludeFromAll") {
        const information = await api<Info>(scoped("info", scope), undefined, undefined, controller.signal);
        if (controller.signal.aborted || token !== pageToken.current) return;
        setInfo(information);
      }
      notify(field === "pinned" ? updated.pinned ? "已固定到侧栏" : "已取消固定" : updated.excludeFromAll ? "已从全部素材排除，仍可在收藏集等入口查看" : "已取消该收藏集的排除设置");
    } catch (error) { if (!controller.signal.aborted) notify(saved ? "设置已保存，界面同步失败，请点击刷新" : error instanceof Error ? error.message : String(error)); }
    finally { if (galleryRequest.current === controller) { galleryRequest.current = null; setBusy(false); } }
  }
  async function saveCollectionGroups(next: CollectionGroupState) {
    if (busy || loading || collectionLayoutSaving.current) throw new Error("正在同步收藏集，请稍后重试");
    const previous = collectionLayoutRef.current;
    const token = pageToken.current;
    if (next.revision !== previous.revision) throw new Error("分组列表已变化，请重试");
    collectionLayoutEpoch.current++;
    collectionLayoutSaving.current = true;
    setBusy(true);
    adoptCollectionLayout(next);
    try {
      const saved = await api<CollectionGroupState>("collection-groups", { baseRevision: previous.revision, groups: next.groups, collectionOrder: next.collectionOrder }, "PUT", AbortSignal.timeout(15000));
      adoptCollectionLayout(saved);
      notify("收藏集分组已保存");
    } catch (error) {
      adoptCollectionLayout(previous);
      let message = error instanceof Error ? error.message : String(error);
      if (error instanceof ApiError && error.status === 409) {
        try {
          const [latest, list] = await Promise.all([
            api<CollectionGroupState>("collection-groups", undefined, undefined, AbortSignal.timeout(15000)),
            api<{ items: Entity[] }>(scoped("collections", scope), undefined, undefined, AbortSignal.timeout(15000))
          ]);
          adoptCollectionLayout(latest);
          if (token === pageToken.current && scope === currentScope.current) setCollections(list.items);
          message = "分组已在其他页面更改，已同步列表，请重试";
        } catch { message = "分组已在其他页面更改，请点击刷新后重试"; }
      } else if (!(error instanceof ApiError)) {
        message = "未能确认分组保存结果，请点击刷新后重试";
      }
      notify(message);
      throw new Error(message);
    } finally {
      collectionLayoutEpoch.current++;
      collectionLayoutSaving.current = false;
      setBusy(false);
    }
  }
  async function saveCollectionGroupName(group: CollectionIndexGroup | undefined, collection: Entity | undefined, name: string) {
    const current = collectionLayoutRef.current;
    let next: CollectionGroupState;
    if (group) {
      if (!current.groups.some(item => item.id === group.id)) throw new Error("分组已不存在，请关闭后重试");
      next = { ...current, groups: current.groups.map(item => item.id === group.id ? { ...item, name } : item) };
    } else {
      const created: CollectionIndexGroup = { id: crypto.randomUUID().replaceAll("-", ""), name, scope, collectionIds: collection ? [collection.id] : [] };
      next = { ...current, groups: [...current.groups.map(item => collection ? { ...item, collectionIds: item.collectionIds.filter(id => id !== collection.id) } : item), created] };
    }
    await saveCollectionGroups(next);
    setModal(current => current === modal ? null : current);
  }
  async function entitySaved(kind: "tags" | "collections", previous: Entity | undefined, renameOnly: boolean | undefined, updated: Entity) {
    if (scope !== currentScope.current) return;
    if (kind === "tags") {
      setModal(current => current === modal ? null : current);
      changed(); notify("已保存");
      return;
    }
    let synced = true;
    let refreshed: Entity[] | undefined;
    collectionLayoutEpoch.current++;
    if (view === "collections") {
      try {
        const [layout, list] = await Promise.all([
          api<CollectionGroupState>("collection-groups", undefined, undefined, AbortSignal.timeout(15000)),
          api<{ items: Entity[] }>(scoped("collections", scope), undefined, undefined, AbortSignal.timeout(15000))
        ]);
        adoptCollectionLayout(layout);
        refreshed = list.items;
      } catch { synced = false; changed(); }
    }
    if (scope !== currentScope.current) return;
    const visible = scope === "normal" ? !updated.hidden : updated.hidden || updated.count > 0 || !!previous;
    setCollections(items => refreshed ?? [...items.filter(item => item.id !== updated.id), ...(visible ? [updated] : [])]);
    setModal(current => current === modal ? null : current);
    if ((view !== kind) || (previous && !renameOnly)) changed();
    notify(synced ? "已保存" : "收藏集已保存，列表同步失败，请点击刷新");
  }
  async function retry(ids: string[]) {
    try { await api("assets/retry", { ids }); changed(); notify("已重新加入处理队列"); }
    catch (error) { notify(error instanceof Error ? error.message : String(error)); }
  }
  function select(asset: Asset, index: number, range = false) {
    cancelSelectAll();
    setSelected(previous => {
      const next = new Set(previous);
      if (range && lastSelected.current >= 0) for (let i = Math.min(index, lastSelected.current); i <= Math.max(index, lastSelected.current); i++) next.add(galleryAssets[i].id);
      else if (next.has(asset.id)) next.delete(asset.id); else next.add(asset.id);
      return next;
    });
    lastSelected.current = index;
  }
  const viewerIndex = viewer ? galleryAssets.findIndex(item => item.id === viewer.id) : -1;
  let previousTankAsset: Asset | undefined;
  for (let i = viewerIndex - 1; i >= 0; i--) if (canDecodeTank(galleryAssets[i])) { previousTankAsset = galleryAssets[i]; break; }
  let nextTankAsset: Asset | undefined;
  for (let i = viewerIndex + 1; i < galleryAssets.length; i++) if (canDecodeTank(galleryAssets[i])) { nextTankAsset = galleryAssets[i]; break; }
  function renderMedia(asset: Asset, groupOpen?: boolean) {
    const index = galleryIndices.get(asset.id) ?? -1;
    return <MediaCard key={asset.id} asset={asset} retryKey={refresh} tagId={tagId} collectionId={collectionId} selected={selected.has(asset.id)} selecting={selecting || !!selected.size} active={groupOpen !== false} loading="lazy" open={event => { if (selecting || selected.size || event.ctrlKey || event.metaKey || event.shiftKey) select(asset, index, event.shiftKey); else openViewer(asset); }} select={range => select(asset, index, range)} tagDragKey={tagDragKey} tagBusy={tagBusy} changeTag={(id, tag, remove) => void changeTag(id, tag, remove)} />;
  }
  const gallery = collectionId ? <CollectionGallery entries={entries} expanded={expandedGroups} loadingGroups={groupLoading} groupErrors={groupErrors} formation={groupFormation} selected={selected} busy={busy || loading || selectingAll} render={renderMedia} toggle={toggleGroup} loadMoreGroup={group => void loadGroupMembers(group, groupPages[group.id]?.nextOffset ?? 0)} retryGroup={group => void loadGroupMembers(group, groupPages[group.id]?.nextOffset ?? 0)} selectGroup={selectGroup} add={group => void editGroup(group, "add")} rename={group => setModal({ type: "group", group })} saveName={saveGroupName} dissolve={group => void editGroup(group, "dissolve")} />
    : view === "screenshots" ? <div className={`gallery screenshot-gallery ${selecting ? "selecting" : ""}`}>{assets.map(asset => renderMedia(asset))}</div>
    : <MasonryGallery className={selecting ? "selecting" : ""}>{assets.map(asset => renderMedia(asset))}</MasonryGallery>;
  const indexSearch = search.trim().toLocaleLowerCase();
  const indexEntities = (view === "collections" ? collections : tags).filter(entity => entity.name.toLocaleLowerCase().includes(indexSearch));
  const entityIndex = view === "collections" && !contentReady ? <div className="skeleton-gallery" aria-label="正在读取收藏集">{Array.from({ length: 6 }, (_, index) => <div key={index} style={{ aspectRatio: 1.45 }} />)}</div> : view === "collections" ? <CollectionIndex key={scope} items={collections} query={indexSearch} scope={scope} state={collectionLayout} searching={!!indexSearch} busy={busy || loading || !contentReady || !!error} save={saveCollectionGroups} open={entity => navigate("all", "", entity.id)} edit={entity => setModal({ type: "entity", kind: "collections", entity })} rename={entity => setModal({ type: "entity", kind: "collections", entity, renameOnly: true })} pin={entity => void toggleCollectionPreference(entity, "pinned")} exclude={entity => void toggleCollectionPreference(entity, "excludeFromAll")} remove={entity => setModal({ type: "remove-entity", kind: "collections", entity })} create={groupId => setModal({ type: "entity", kind: "collections", groupId })} createGroup={collection => setModal({ type: "collection-group", collection })} renameGroup={group => setModal({ type: "collection-group", group })} removeGroup={group => setModal({ type: "remove-collection-group", group })} /> : <EntityGrid key={`${scope}:tags`} items={indexEntities} searching={!!indexSearch} busy={busy || loading || !contentReady || !!error} rename={entity => setModal({ type: "entity", kind: "tags", entity, renameOnly: true })} pin={() => {}} exclude={() => {}} kind="tags" open={entity => navigate("all", entity.id)} edit={entity => setModal({ type: "entity", kind: "tags", entity })} remove={entity => setModal({ type: "remove-entity", kind: "tags", entity })} create={() => setModal({ type: "entity", kind: "tags" })} />;
  return <div className={`app ${scope === "hidden" ? "hidden-mode" : ""} ${assetView && (selecting || selected.size) ? "has-selection" : ""}`}>
    <input className="file-input" ref={picker} type="file" multiple accept="image/*,video/*,.svg,.ico,.apng,.mkv,.webm" onChange={event => {
      const files = Array.from(event.target.files || []);
      const target = uploadResumeTarget.current;
      receiveFiles(target ? files.slice(0, 1) : files, target || currentUploadTarget());
      if (target && files.length > 1) notify("续传只使用第一个文件，请重新选择其他待续传原文件");
      uploadResumeTarget.current = undefined; event.target.value = "";
    }} />
    <input className="file-input" ref={folderPicker} type="file" multiple {...{ webkitdirectory: "" }} onChange={event => { receiveFiles(Array.from(event.target.files || [])); event.target.value = ""; }} />
    <iframe className="file-input" name="curio-download" title="素材下载响应" ref={downloadFrame} onLoad={downloadLoaded} />
    <form className="file-input" method="POST" action={`${base}api/download`} target="curio-download" ref={downloadForm}>
      <input type="hidden" name="ids" value={[...selected].join(",")} readOnly />
    </form>
    <MotionPresence present={sidebarOpen} variant="shade">{sidebarOpen && <button className="sidebar-shade" aria-label="关闭导航" onClick={() => setSidebarOpen(false)} />}</MotionPresence>
    <aside className={`sidebar ${sidebarOpen ? "open" : ""}`}><Brand home={() => navigate("all")} switchScope={switchScope} />
      <nav className="navigation motion-tabs" ref={primaryIndicator.ref} style={primaryIndicator.style}>
        <Nav icon={<Grid2X2 size={18} />} label="全部素材" active={view === "all" && !tagId && !collectionId} count={info?.total} click={() => navigate("all")} />
        <Nav icon={<Inbox size={18} />} label="未整理" active={view === "inbox"} count={info?.unorganized} click={() => navigate("inbox")} />
        <Nav icon={<Star size={18} />} label="星标" active={view === "starred"} count={info?.starred} click={() => navigate("starred")} />
        <Nav icon={<Folder size={18} />} label="收藏集" active={view === "collections"} count={info ? collections.length : undefined} click={() => navigate("collections")} />
        <Nav icon={<Gamepad2 size={18} />} label="游戏截图" active={view === "games" || view === "screenshots"} count={info?.screenshots} click={() => navigate("games")} />
      </nav>
      {!!pinnedCollections.length && <div className="sidebar-section"><div className="sidebar-section-heading"><button onClick={() => navigate("collections")}>固定收藏集</button><button className="icon-button" aria-label="新建收藏集" onClick={() => setModal({ type: "entity", kind: "collections" })}><Plus size={14} /></button></div><div className="sidebar-entities">{pinnedCollections.map(collection => <button key={collection.id} className={collectionId === collection.id ? "active" : ""} onClick={() => navigate("all", "", collection.id)}><Pin size={15} className="sidebar-pin" /><span>{collection.name}</span><small>{collection.count}</small></button>)}</div></div>}
      <div className="sidebar-section"><div className="sidebar-section-heading"><button onClick={() => navigate("tags")}>标签</button><button className="icon-button" aria-label="新建标签" onClick={() => setModal({ type: "entity", kind: "tags" })}><Plus size={14} /></button></div><div className="sidebar-tag-list">{tags.slice(0, 10).map(tag => <TagChip className={tagId === tag.id ? "active" : ""} key={tag.id} tag={tag} cancelKey={tagDragKey} disabled={tagBusy} click={() => navigate("all", tag.id)} remove={() => setModal({ type: "remove-entity", kind: "tags", entity: tag })} change={(id, tag, remove) => void changeTag(id, tag, remove)} />)}{!tags.length && <button className="sidebar-placeholder" onClick={() => setModal({ type: "entity", kind: "tags" })}>添加用途或主题标签</button>}{tags.length > 10 && <button className="sidebar-more" onClick={() => navigate("tags")}>全部标签</button>}</div></div>
      <div className="sidebar-bottom">{!!pendingUploads && <button className="transfer-mini" onClick={() => setModal({ type: "upload" })}><Upload size={18} /><div><strong>{uploadLabel}</strong><small>{pendingUploads} 个文件待完成</small></div></button>}<nav className="navigation secondary motion-tabs" ref={secondaryIndicator.ref} style={secondaryIndicator.style}><Nav icon={<Layers3 size={17} />} label="任务中心" active={view === "jobs"} count={(info?.queued || 0) + (info?.errors || 0) || undefined} click={() => navigate("jobs")} /><Nav icon={<Trash2 size={17} />} label="回收站" active={view === "trash"} count={info?.trash || undefined} click={() => navigate("trash")} /></nav><div className="sidebar-storage"><span className="mode-dot" /><span>{info ? `${info.catalogTotal.toLocaleString()} 个素材 · ${bytes(info.bytes)}` : "连接素材库…"}</span></div></div>
    </aside>
    <main className="main"><header className="topbar"><div className="breadcrumb"><button className="icon-button mobile-menu" aria-label="打开导航" onClick={() => setSidebarOpen(true)}><Menu size={22} /></button><span className="desktop-label">视觉收藏库</span><span className="crumb-separator">/</span><span>{title}</span></div><div className="top-actions"><label className="search"><Search size={16} /><input type="search" value={query} onChange={event => { setQuery(event.target.value); if (view === "jobs") navigate("all"); }} placeholder={view === "games" ? "搜索游戏名、Steam ID" : view === "tags" ? "搜索标签名称" : view === "collections" ? "搜索收藏集名称" : "搜索名称、游戏、标签、备注"} aria-label={view === "tags" ? "搜索标签" : view === "collections" ? "搜索收藏集" : "搜索素材"} />{query && <button className="icon-button" aria-label="清空搜索" onClick={() => setQuery("")}><X size={14} /></button>}</label><button className="button primary collect-button" onClick={() => setModal({ type: "upload" })}><Plus size={17} /><span>收集素材</span></button></div></header>
      {scope === "hidden" && <div className="hidden-banner"><span><EyeOff size={15} />隐藏模式</span><button onClick={switchScope}>返回普通模式 <Eye size={14} /></button></div>}
      <div className="page"><div className="page-heading"><div><div className="page-caption">{view === "games" || view === "screenshots" ? "游戏截图" : activeEntity ? collectionId ? "收藏集" : "标签" : "Curio"}</div><h1>{title}{!loading && <span className="heading-count">{assetView ? total.toLocaleString() : view === "games" ? games.length : view === "collections" || view === "tags" ? indexEntities.length : jobTotal}</span>}</h1></div><div className="heading-actions">{activeGame && <><button className="button" onClick={() => setModal({ type: "game", game: activeGame })}><MoreHorizontal size={16} />编辑游戏名称</button><button className="button danger" onClick={() => setModal({ type: "remove-game", game: activeGame })}><Trash2 size={16} />删除游戏夹</button></>}{view === "games" && <button className="button" onClick={() => setModal({ type: "game" })}><Plus size={16} />新建游戏</button>}{activeEntity && <button className="button" onClick={() => setModal({ type: "entity", kind: collectionId ? "collections" : "tags", entity: activeEntity })}><MoreHorizontal size={16} />管理</button>}{(view === "collections" || view === "tags") && <button className="button" onClick={() => setModal({ type: "entity", kind: view })}><Plus size={16} />新建{view === "collections" ? "收藏集" : "标签"}</button>}<button className="icon-button" aria-label="刷新" title="刷新" onClick={changed}><RefreshCw size={17} className={loading ? "spin" : ""} /></button></div></div>
        {(view === "games" || view === "screenshots") && <div className="game-context"><button className="button subtle" onClick={() => navigate("games")}><Gamepad2 size={14} />按游戏浏览</button><button className="button subtle" onClick={() => navigate("screenshots")}>全部截图</button><button className="button subtle" onClick={() => navigate("screenshots", "", "", "push", "unassigned")}>未指定游戏</button>{activeGame?.steamAppId && <span>Steam App ID：{activeGame.steamAppId}</span>}<span>Steam 文件名自动识别 · 未知时间排在最后</span></div>}
        {assetView && <><div className="library-toolbar">
          <div className="kind-tabs motion-tabs" ref={kindIndicator.ref} style={kindIndicator.style}>{(view === "screenshots" ? [["", "全部"], ["image", "图片"], ["video", "录像"]] : [["", "全部"], ["image", "图片"], ["animation", "动图"], ["video", "视频"]]).map(([kind, label]) => <button key={kind} className={filters.kind === kind ? "active" : ""} aria-pressed={filters.kind === kind} onClick={() => setFilters({ ...filters, kind })}>{label}</button>)}</div>
          <div className="toolbar-right">
            {collectionId && <button className="collection-group-display" role="switch" aria-checked={groupedCollection} disabled={busy || loading || loadingMore || selectingAll || !contentReady} title={groupedCollection ? "关闭后平铺显示全部素材，保留已有分组" : "打开后恢复分组显示"} onClick={toggleCollectionGroups}><span className="collection-group-display-track" aria-hidden="true" />按分组显示</button>}
            {collectionId && activeEntity && <button className="button" disabled={busy || !contentReady} onClick={() => setModal({ type: "similarity", collection: activeEntity })}><Copy size={15} />查找相似项</button>}
            <label className="sort"><ArrowDownWideNarrow size={15} />
            <select value={sort} aria-label="排序" onChange={event => setSort(event.target.value)}>
              <option value="capturedNewest">截图：新到旧</option><option value="capturedOldest">截图：旧到新</option>
              <option value="newest">最近收集</option><option value="oldest">最早收集</option><option value="name">名称</option><option value="filename">文件名</option><option value="size">文件大小</option>
            </select></label>
            <button className={`filter-toggle ${filterOpen || activeFilters.some(([key]) => key !== "kind") ? "active" : ""}`} aria-expanded={filterOpen} aria-controls="library-filters" onClick={() => setFilterOpen(!filterOpen)}><SlidersHorizontal size={15} />筛选</button>
            <button className={`icon-button ${selecting ? "is-active" : ""}`} title="批量选择" aria-label="批量选择" onClick={() => { cancelSelectAll(); setSelecting(!selecting); setSelected(new Set()); }}><Check size={17} /></button>
            <label className="density" title="显示密度"><Grid2X2 size={13} /><input type="range" min="140" max="340" value={density} aria-label="缩略图大小" onChange={event => setDensity(Number(event.target.value))} /></label>
          </div></div>
          <CollapsibleRegion open={filterOpen} id="library-filters" className="filter-region"><FilterPanel value={filters} change={setFilters} clear={() => setFilters(emptyFilter)} /></CollapsibleRegion>
          <CollapsibleRegion open={!!activeFilters.filter(([key]) => key !== "kind").length} className="active-filter-region"><div className="active-filters">{activeFilters.filter(([key]) => key !== "kind").map(([key, value]) => <button key={key} onClick={() => setFilters({ ...filters, [key]: "" })}>{filterLabel(key, value)}<X size={11} /></button>)}<button className="clear" onClick={() => setFilters({ ...emptyFilter, kind: filters.kind })}>清除筛选</button></div></CollapsibleRegion>
        </>}
        {error && contentReady && <div className="inline-error" role="alert">更新失败，仍显示上次内容：{error} <button className="button" onClick={changed}>重试</button></div>}
        {error && !contentReady ? <Empty icon={<CircleAlert size={30} />} title="暂时无法读取素材库" description={error}><button className="button" onClick={changed}><RotateCw size={15} />重试</button></Empty> : !contentReady && assetView ? <div className="skeleton-gallery" style={{ "--tile-width": `${density}px` } as CSSProperties}>{Array.from({ length: 12 }, (_, index) => <div key={index} style={{ aspectRatio: [0.85, 1.25, 1, 0.68][index % 4] }} />)}</div> : assetView ? assets.length ? <>
          {collectionId && loadedGroupedCollection && !groups.length && <p className="group-help"><Layers3 size={13} />选中多个素材，即可组成一组，也可以添加分组名称。</p>}
          <div className="gallery-results" aria-busy={loading} inert={loading || !!error} style={{ "--tile-width": `${density}px` } as CSSProperties}>{gallery}</div>
          {hasMore && <div className="load-more" ref={loadMoreTarget}><button className="button" onClick={() => void loadMore()} disabled={loading || !!error || loadingMore || selectingAll || busy}>{loadingMore && <RotateCw size={15} className="spin" />}{loadingMore ? "正在加载…" : loadMoreFailed ? "重试加载" : "加载更多"} {!loadedGroupedCollection && <span>{assets.length} / {total}</span>}</button></div>}
        </> : <Empty icon={view === "trash" ? <Trash2 size={30} /> : search || activeFilters.length ? <Search size={30} /> : view === "screenshots" ? <Gamepad2 size={32} /> : view === "inbox" ? <Inbox size={30} /> : view === "starred" ? <Star size={30} /> : <Image size={32} strokeWidth={1.3} />} title={search || activeFilters.length ? "没有找到匹配的素材" : view === "trash" ? "回收站是空的" : view === "screenshots" ? "这里还没有游戏截图" : view === "inbox" ? "没有待整理的素材" : view === "starred" ? "还没有星标素材" : scope === "hidden" ? "隐藏模式暂无素材" : activeEntity ? "这里还没有素材" : "开始你的视觉收藏"} description={search || activeFilters.length ? "试试其他关键词，或减少筛选条件。" : view === "screenshots" ? "在这里上传图片或录像；Steam 文件名自动分组，其他来源进入未指定游戏。" : view === "trash" ? "移除的素材会先保留在这里，可以随时恢复。" : view === "starred" ? "给常用或喜欢的素材添加星标，方便再次找到。" : view === "inbox" ? "没有标签、收藏集且未归入游戏截图的素材会显示在这里，可通过整理功能归类。" : "图标、头像、壁纸、梗图、截图和录像，都可以收集到这里。"}>{!["trash", "starred"].includes(view) && !search && !activeFilters.length && <button className="button primary" onClick={() => setModal({ type: "upload" })}><Plus size={17} />收集素材</button>}</Empty> : view === "games" ? <GamesGrid games={games} query={search} open={game => navigate("screenshots", "", "", "push", game.id)} edit={game => setModal({ type: "game", game })} remove={game => setModal({ type: "remove-game", game })} create={() => setModal({ type: "game" })} /> : view === "collections" || view === "tags" ? entityIndex : <Jobs items={contentReady ? jobs : []} filter={jobFilter} changeFilter={setJobFilter} total={jobTotal} nextOffset={jobNextOffset} loading={loading} loadingMore={loadingMore} loadMore={() => void loadMoreJobs()} retry={retry} open={async id => { try { openViewer(await api<Asset>(scoped(`assets/${id}`, scope))); } catch (error) { notify(error instanceof Error ? error.message : String(error)); } }} />}
      </div>
    </main>
    <MotionPresence key={`selection:${scope}`} present={assetView && (selecting || !!selected.size)} variant="dock">{assetView && (selecting || !!selected.size) && <div className="selection-bar" ref={selectionBar} inert={loading || !!error || !contentReady}>
      <button className="icon-button" aria-label="退出选择" title="退出选择 (Esc)" onClick={exitSelection}><X size={17} /></button>
      <strong>已选 {selected.size} 项</strong>
      <button className="button subtle" title="全选当前筛选结果，包含尚未加载的素材" disabled={loading || loadingMore || selectingAll || busy || !total || !!error} onClick={() => void selectAll()}>{selectingAll ? <><RotateCw size={14} className="spin" />正在全选</> : allSelected ? "取消全选" : "全选"}</button>
      {!!selected.size && !selectingAll && <><span className="selection-divider" />{view !== "trash" ? <>
        <button className="button" title={selectedSupportGames ? undefined : "仅图片和录像可移入游戏截图"} disabled={busy || !selectedSupportGames} onClick={() => setModal({ type: "screenshots", ids: [...selected] })}><Gamepad2 size={15} />移入游戏截图</button>
        <button className="button" disabled={busy || !selectionComplete} onClick={() => setModal({ type: "memberships", kind: "tags", ids: [...selected] })}><Tag size={15} />标签</button>
        <button className="button" disabled={busy || !selectionComplete} onClick={() => {
          const groupIds = groups.filter(group => group.assetIds.every(id => selected.has(id))).map(group => group.id);
          setModal({ type: "memberships", kind: "collections", ids: [...selected], preserveCollectionGroups: collectionId && groupIds.length ? { collectionId, groupIds } : undefined });
        }}><Folder size={15} />收藏集</button>
        {collectionId && loadedGroupedCollection && <><button className="button group-create" title="将所选未分组素材组成一组，已分组素材会被忽略" disabled={busy || loading || selectedUngroupedIds.length < 2 || selected.size > 2000} onClick={() => setModal({ type: "group", ids: selectedUngroupedIds })}><Group size={15} />组成一组</button>{selectedInGroups && <button className="button" disabled={busy || loading} onClick={() => void editGroup(null, "remove")}><Ungroup size={15} />移出分组</button>}</>}
        {(collectionId || tagId) && <button className="button" title="仅移除当前关联，保留素材与其他标签、收藏集" disabled={busy} onClick={() => void patch([...selected], collectionId ? { removeCollectionIds: [collectionId] } : { removeTagIds: [tagId] }, collectionId ? "已移出当前收藏集" : "已移出当前标签")}><Unlink size={15} />{collectionId ? "移出当前收藏集" : "移出当前标签"}</button>}<button className="icon-button" title={selectedAreStarred ? "取消星标" : "添加星标"} aria-label={selectedAreStarred ? "取消星标" : "添加星标"} disabled={busy} onClick={() => void patch([...selected], { starred: !selectedAreStarred }, "星标已更新")}><Star size={17} /></button><button className="icon-button" title="单独隐藏" aria-label="单独隐藏" disabled={busy} onClick={() => void patch([...selected], { hidden: true }, "已标记隐藏")}><EyeOff size={17} /></button><button className="icon-button" title="取消单独隐藏" aria-label="取消单独隐藏" disabled={busy} onClick={() => void patch([...selected], { hidden: false }, "已取消单独隐藏；标签或收藏集的隐藏仍会生效")}><Eye size={17} /></button><button className="icon-button" title="打包下载" aria-label="打包下载" disabled={busy} onClick={downloadSelected}><Download size={17} /></button><button className="icon-button danger" title="移入回收站" aria-label="移入回收站" disabled={busy} onClick={() => void patch([...selected], { trash: true }, "已移入回收站")}><Trash2 size={17} /></button></> : <><button className="button" disabled={busy} onClick={() => void patch([...selected], { trash: false }, "素材已恢复")}><RotateCw size={15} />恢复</button><button className="button danger" disabled={busy} onClick={() => setModal({ type: "purge", ids: [...selected] })}><Trash2 size={15} />永久删除</button></>}</>}
    </div>}</MotionPresence>
    <MotionPresence key={`viewer:${scope}`} present={!!viewer}>{viewer && <Viewer asset={viewer} scope={scope} tags={tags} collections={collections} games={games} direction={viewerDirection} close={closeViewer} previous={viewerIndex > 0 ? () => { setViewerDirection(-1); setViewer(galleryAssets[viewerIndex - 1]); } : undefined} next={viewerIndex >= 0 && viewerIndex < galleryAssets.length - 1 ? () => { setViewerDirection(1); setViewer(galleryAssets[viewerIndex + 1]); } : undefined} previousTank={previousTankAsset ? () => { setViewerDirection(-1); setViewer(previousTankAsset!); } : undefined} nextTank={nextTankAsset ? () => { setViewerDirection(1); setViewer(nextTankAsset!); } : undefined} changed={changed} notify={notify} tagDragKey={tagDragKey} tagBusy={tagBusy} changeTag={(id, tag, remove) => void changeTag(id, tag, remove)} />}</MotionPresence>
    <MotionPresence key={`modal:${scope}`} present={!!modal}>
    {modal?.type === "similarity" && <CollectionSimilarity collection={modal.collection} scope={scope} close={() => setModal(null)} changed={changed} />}
    {modal?.type === "upload" && <UploadPanel scope={scope} targetLabel={uploadTargetLabel || activeEntity?.name} tags={tags} collections={collections} games={games} openAsset={(id, hidden, trashed) => void openImportedAsset(id, hidden, trashed)} close={() => setModal(null)} pick={pickUpload} folder={() => folderPicker.current?.click()} />}
    {modal?.type === "group" && <GroupEditor group={modal.group} count={modal.ids?.length ?? modal.group?.assetIds.length ?? 0} close={() => setModal(null)} save={name => modal.group ? renameGroup(modal.group, name) : editGroup(null, "create", name, modal.ids)} />}
    {modal?.type === "game" && <GameEditor game={modal.game} scope={scope} close={() => setModal(null)} saved={() => { setModal(null); changed(); notify("游戏名称已保存"); }} />}
    {modal?.type === "remove-game" && <RemoveGame game={modal.game} close={() => setModal(null)} confirm={async () => { await api(scoped(`games/${modal.game.id}`, scope), { confirm: true }, "DELETE"); setGames(previous => previous.filter(game => game.id !== modal.game.id)); setModal(null); if (gameId === modal.game.id) navigate("games", "", "", "replace"); changed(); notify("游戏夹已删除，素材保留在未指定游戏中"); }} />}
    {modal?.type === "screenshots" && <ScreenshotEditor count={modal.ids.length} games={games} scope={scope} close={() => setModal(null)} save={async patch => { await api(scoped("assets", scope), { ids: modal.ids, ...patch }, "PATCH"); setModal(null); exitSelection(); changed(); notify("游戏截图归类已保存"); }} />}
    {modal?.type === "entity" && <EntityEditor kind={modal.kind} entity={modal.entity} renameOnly={modal.renameOnly} groupId={modal.groupId} scope={scope} close={() => setModal(null)} saved={updated => entitySaved(modal.kind, modal.entity, modal.renameOnly, updated)} remove={!modal.renameOnly && modal.entity && modal.kind === "collections" ? () => setModal({ type: "remove-entity", kind: modal.kind, entity: modal.entity! }) : undefined} />}
    {modal?.type === "collection-group" && <CollectionIndexGroupEditor group={modal.group} collection={modal.collection} groups={collectionLayout.groups} close={() => setModal(null)} save={name => saveCollectionGroupName(modal.group, modal.collection, name)} />}
    {modal?.type === "remove-collection-group" && <RemoveCollectionIndexGroup group={modal.group} close={() => setModal(null)} confirm={async () => {
      const current = collectionLayoutRef.current;
      await saveCollectionGroups({ ...current, groups: current.groups.filter(group => group.id !== modal.group.id) });
      setModal(current => current === modal ? null : current);
      notify("分组已删除，收藏集和素材全部保留");
    }} />}
    {modal?.type === "memberships" && <MembershipEditor key={modal.kind} kind={modal.kind} count={modal.ids.length} assets={selectedAssets} scope={scope} items={modal.kind === "tags" ? tags : collections} collectionLayout={collectionLayout} preserveCollectionGroups={modal.preserveCollectionGroups} allowAutoGroup={view === "inbox" && modal.kind === "collections"} created={entity => { const update = (items: Entity[]) => [...items.filter(item => item.id !== entity.id), entity]; if (modal.kind === "tags") setTags(update); else setCollections(update); }} close={() => setModal(null)} save={async value => { await api(scoped("assets", scope), { ids: modal.ids, ...value }, "PATCH"); setModal(null); setSelected(new Set()); changed(); notify(value.groupAddedCollections ? "已添加到收藏集并合并成无命名分组" : modal.kind === "tags" ? "标签已更新" : "收藏集已更新"); }} />}
    {modal?.type === "purge" && <Purge count={modal.ids.length} close={() => setModal(null)} confirm={async () => { await api("assets/purge", { ids: modal.ids, confirm: true }); setModal(null); setSelected(new Set()); changed(); notify("永久删除已提交"); }} />}
    {modal?.type === "remove-entity" && <RemoveEntity kind={modal.kind} entity={modal.entity} close={() => setModal(null)} confirm={async () => { await api(`${modal.kind}/${modal.entity.id}`, undefined, "DELETE"); setModal(null); if (tagId === modal.entity.id || collectionId === modal.entity.id) navigate("all"); changed(); notify("已移除，不影响原件"); }} />}
    </MotionPresence>
    <MotionPresence present={dragging}>{dragging && <div className="drop-overlay"><Upload size={42} strokeWidth={1.4} /><strong>松开即可收集</strong><span>{uploadTargetLabel || (scope === "hidden" ? "保存到隐藏模式" : "保存到普通模式")}</span></div>}</MotionPresence>
    <MotionPresence key={`toast:${scope}`} present={!!toast} variant="toast">{toast && <div className="toast" role="status"><Check size={16} /><span>{toast.message}</span>{toast.undo && <button className="button subtle toast-undo" disabled={busy || toastBusy} onClick={() => void undoToast()}>{toastBusy ? "撤销中" : "撤销"}</button>}<button className="icon-button" aria-label="关闭提示" onClick={() => setToast(null)}><X size={14} /></button></div>}</MotionPresence>
  </div>;
}
function Nav({ icon, label, count, active, click }: { icon: React.ReactNode; label: string; count?: number; active: boolean; click: () => void }) {
  return <button className={active ? "active" : ""} onClick={click}>{icon}<span>{label}</span>{count !== undefined && <small>{count.toLocaleString()}</small>}</button>;
}
function filterLabel(key: string, value: string) {
  const names: Record<string, string> = { format: "格式", aspect: "比例", minWidth: "最小宽度", minHeight: "最小高度", maxWidth: "最大宽度", maxHeight: "最大高度", minDuration: "最短时长", maxDuration: "最长时长", minSize: "最小大小", maxSize: "最大大小" };
  const text = key === "aspect" ? ({ square: "正方形", landscape: "横向", portrait: "竖向" })[value] : value;
  return `${names[key] || key}：${text}${key.includes("Size") ? " MB" : key.includes("Duration") ? " 秒" : ""}`;
}
function FilterPanel({ value, change, clear }: { value: Filter; change: (next: Filter) => void; clear: () => void }) {
  const number = (key: keyof Filter, label: string, placeholder: string) => <label>{label}<input type="number" min="0" value={value[key]} placeholder={placeholder} onChange={event => change({ ...value, [key]: event.target.value })} /></label>;
  return <section className="filter-panel"><div className="filter-grid"><label>格式<select value={value.format} onChange={event => change({ ...value, format: event.target.value })}><option value="">全部格式</option>{["jpg", "jpeg", "png", "webp", "gif", "apng", "svg", "ico", "avif", "mp4", "mov", "mkv", "webm"].map(format => <option key={format} value={format}>{format.toUpperCase()}</option>)}</select></label><label>画面比例<select value={value.aspect} onChange={event => change({ ...value, aspect: event.target.value })}><option value="">全部比例</option><option value="square">正方形</option><option value="landscape">横向</option><option value="portrait">竖向</option></select></label>{number("minWidth", "最小宽度", "像素")}{number("minHeight", "最小高度", "像素")}{number("maxWidth", "最大宽度", "像素")}{number("maxHeight", "最大高度", "像素")}{number("minDuration", "最短时长", "秒")}{number("maxDuration", "最长时长", "秒")}{number("minSize", "最小文件", "MB")}{number("maxSize", "最大文件", "MB")}</div><button className="button subtle" onClick={clear}>重置筛选</button></section>;
}
function EntityEditor({ kind, entity, renameOnly = false, groupId, scope, close, saved, remove }: { kind: "tags" | "collections"; entity?: Entity; renameOnly?: boolean; groupId?: string; scope: Scope; close: () => void; saved: (entity: Entity) => Promise<void> | void; remove?: () => void }) {
  const [name, setName] = useState(entity?.name || "");
  const [hidden, setHidden] = useState(entity?.hidden ?? scope === "hidden");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const label = kind === "collections" ? "收藏集" : "标签";
  const dirty = name !== (entity?.name || "") || hidden !== (entity?.hidden ?? scope === "hidden");
  async function save() {
    if (!name.trim() || busy) return;
    setBusy(true); setError("");
    try {
      const updated = await api<Entity>(scoped(entity ? `${kind}/${entity.id}` : kind, scope), { name: name.trim(), ...(renameOnly ? {} : { hidden }), ...(!entity && groupId ? { groupId } : {}) }, entity ? "PATCH" : "POST");
      await saved(updated);
    }
    catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }
  return <Dialog title={`${renameOnly ? "重命名" : entity ? "编辑" : "新建"}${label}`} close={close} dirty={dirty} busy={busy}><form className="metadata-form" onSubmit={event => { event.preventDefault(); void save(); }}><label>名称<input value={name} disabled={busy} onChange={event => setName(event.target.value)} maxLength={200} placeholder={kind === "collections" ? "例如：桌面壁纸、某款游戏" : "例如：头像、梗图"} autoFocus={renameOnly} onFocus={event => { if (renameOnly) event.currentTarget.select(); }} /></label>{!renameOnly && <><div className="form-switches"><label><input type="checkbox" checked={hidden} disabled={busy} onChange={event => setHidden(event.target.checked)} />隐藏此{label}</label></div><p className="form-help">隐藏后，关联的全部素材都会进入隐藏模式，即使它们同时属于其他普通{label}。</p></>}{error && <div className="inline-error">{error}</div>}<footer className="dialog-footer">{remove && <button type="button" className="button danger entity-delete" disabled={busy} onClick={() => { if (dirty) setError("请先保存或取消当前修改，再删除收藏集"); else remove(); }}><Trash2 size={15} />删除收藏集</button>}<button type="button" className="button" data-dialog-close disabled={busy}>取消</button><button className="button primary" type="submit" disabled={!name.trim() || busy}>{busy ? <RotateCw size={15} className="spin" /> : <Check size={15} />}保存</button></footer></form></Dialog>;
}
function MembershipEditor({ kind, count, assets, scope, items, collectionLayout, preserveCollectionGroups, allowAutoGroup = false, created, close, save }: { kind: "tags" | "collections"; count: number; assets: Asset[]; scope: Scope; items: Entity[]; collectionLayout: CollectionGroupState; preserveCollectionGroups?: Patch["preserveCollectionGroups"]; allowAutoGroup?: boolean; created: (entity: Entity) => void; close: () => void; save: (value: Patch) => Promise<void> }) {
  const label = kind === "tags" ? "标签" : "收藏集";
  // Keep the opening baseline stable while library polling refreshes the props.
  const [initialIds] = useState(() => {
    const memberships = assets.map(asset => new Set(asset[kind].map(item => item.id)));
    return [...(memberships[0] ?? [])].filter(id => memberships.every(ids => ids.has(id)));
  });
  const [selectedIds, setSelectedIds] = useState(initialIds);
  const [autoGroup, setAutoGroup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const working = busy || creating;
  const initial = new Set(initialIds);
  const selected = new Set(selectedIds);
  const addIds = selectedIds.filter(id => !initial.has(id));
  const removeIds = initialIds.filter(id => !selected.has(id));
  const membershipChanged = !!addIds.length || !!removeIds.length;
  const dirty = membershipChanged || autoGroup;
  const canSubmit = membershipChanged && (!autoGroup || !!addIds.length);
  async function submit() {
    if (working || !canSubmit) return;
    setBusy(true); setError("");
    const value: Patch = kind === "tags"
      ? { addTagIds: addIds, removeTagIds: removeIds }
      : { addCollectionIds: addIds, removeCollectionIds: removeIds, preserveCollectionGroups: addIds.length ? preserveCollectionGroups : undefined, groupAddedCollections: autoGroup || undefined };
    try { await save(value); } catch (error) { setError(error instanceof Error ? error.message : String(error)); } finally { setBusy(false); }
  }
  return <Dialog title={`管理${label} · ${count} 个素材`} close={close} wide dirty={dirty} busy={working}>
    <div className={`metadata-form ${kind === "collections" ? "collection-membership-form" : ""}`}>
      <p className="form-help">已勾选所有所选素材共同所在的{label}。取消勾选即移除，新增勾选即添加，点击应用后保存；未改动的关联保持原样。</p>
      {preserveCollectionGroups && <p className="form-help">已完整选中 {preserveCollectionGroups.groupIds.length} 个分组，新增收藏集时将保留分组及名称。</p>}
      <EntityPicker kind={kind} scope={scope} items={items} selected={selectedIds} change={setSelectedIds} disabled={busy} onBusyChange={setCreating} onCreated={created} collectionLayout={collectionLayout} />
      {allowAutoGroup && <><div className="form-switches"><label><input type="checkbox" checked={autoGroup} disabled={working || count < 2} onChange={event => setAutoGroup(event.target.checked)} />自动合并成一组</label></div><p className="form-help">{count < 2 ? "至少选择两个素材才能自动合并成一组。" : "添加到收藏集的同时，将所选素材合并为无命名分组；选择多个收藏集时，每个收藏集分别创建一组。"}</p></>}
      <p className="form-help">有标签、收藏集或归入游戏截图的素材算作已整理；全部移除后回到未整理。</p>
      {error && <div className="inline-error">{error}</div>}
      <footer className="dialog-footer"><button className="button" data-dialog-close disabled={working}>取消</button><button className="button primary" onClick={() => void submit()} disabled={working || !canSubmit}>{busy ? <RotateCw size={15} className="spin" /> : <Check size={15} />}应用</button></footer>
    </div>
  </Dialog>;
}
function Purge({ count, close, confirm }: { count: number; close: () => void; confirm: () => Promise<void> }) {
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return <Dialog title="永久删除素材" close={close} busy={busy}><div className="confirm-content"><div className="danger-icon"><Trash2 size={27} /></div><p>将永久删除选中的 <strong>{count}</strong> 个素材及其原件，不能从回收站恢复。</p><p className="muted">不会影响其他素材或已有备份。</p><label className="confirm-check"><input type="checkbox" checked={checked} disabled={busy} onChange={event => setChecked(event.target.checked)} />我确认永久删除这些原件</label>{error && <div className="inline-error">{error}</div>}</div><footer className="dialog-footer"><button className="button" data-dialog-close disabled={busy}>取消</button><button className="button danger filled" disabled={!checked || busy} onClick={async () => { setBusy(true); try { await confirm(); } catch (error) { setError(error instanceof Error ? error.message : String(error)); setBusy(false); } }}>{busy ? <RotateCw size={15} className="spin" /> : <Trash2 size={15} />}永久删除</button></footer></Dialog>;
}
function RemoveEntity({ kind, entity, close, confirm }: { kind: "tags" | "collections"; entity: Entity; close: () => void; confirm: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return <Dialog title={kind === "tags" ? "移除标签" : "删除收藏集"} close={close} busy={busy}><div className="confirm-content"><p>{kind === "tags" ? "移除" : "删除"}“{entity.name}”及其关联{kind === "collections" ? "、内部的分组" : ""}，不会删除任何素材原件。</p>{entity.hidden && <p className="muted">仅通过它继承隐藏的素材，将恢复为普通模式可见。</p>}{error && <div className="inline-error">{error}</div>}</div><footer className="dialog-footer"><button className="button" data-dialog-close disabled={busy}>取消</button><button className="button danger" disabled={busy} onClick={async () => { setBusy(true); try { await confirm(); } catch (error) { setError(error instanceof Error ? error.message : String(error)); setBusy(false); } }}>{kind === "tags" ? "确认移除" : "确认删除"}</button></footer></Dialog>;
}
function Jobs({ items, filter, changeFilter, total, nextOffset, loading, loadingMore, loadMore, retry, open }: { items: Job[]; filter: JobFilter; changeFilter: (filter: JobFilter) => void; total: number; nextOffset: number | null; loading: boolean; loadingMore: boolean; loadMore: () => void; retry: (ids: string[]) => Promise<void>; open: (id: string) => Promise<void> }) {
  const [retrying, setRetrying] = useState(false);
  const indicator = useSlidingIndicator(filter);
  const failed = items.filter(item => item.status === "error");
  async function retryItems(ids: string[]) {
    if (retrying || loading || !ids.length) return;
    setRetrying(true);
    try { await retry(ids.slice(0, 2000)); }
    finally { setRetrying(false); }
  }
  return <>
    <div className="jobs-toolbar"><div className="kind-tabs motion-tabs" ref={indicator.ref} style={indicator.style}>{([["all", "全部"], ["active", "进行中"], ["ready", "已完成"], ["error", "失败"]] as [JobFilter, string][]).map(([value, label]) => <button key={value} className={filter === value ? "active" : ""} aria-pressed={filter === value} onClick={() => changeFilter(value)}>{label}</button>)}</div>{!!failed.length && <button className="button" disabled={loading || retrying} onClick={() => void retryItems(failed.map(item => item.assetId))}><RotateCw size={15} className={retrying ? "spin" : ""} />重试已显示失败项</button>}</div>
    <p className="form-help">未完成和失败的任务优先显示；已完成记录保留 24 小时。</p>
    {items.length ? <div className="jobs-list" aria-busy={loading}>{items.map(job => <div className="job-row" key={job.id}><div className={`job-status-icon ${job.status}`}>{job.thumbnailUrl ? <img src={job.thumbnailUrl} alt="" /> : job.status === "error" ? <CircleAlert size={19} /> : job.status === "ready" ? <Check size={19} /> : <RotateCw size={18} className={job.status === "processing" ? "spin" : ""} />}</div><div className="job-description"><button onClick={() => void open(job.assetId)}>{job.name}</button><div><span>{stateNames[job.status] || job.status}</span>{job.stage && <span>{job.stage}</span>}{job.engine && <span>{job.engine}</span>}{job.updatedAt && <span>{new Date(job.updatedAt).toLocaleString("zh-CN", { hour12: false })}</span>}</div>{job.error && <p>{job.error}</p>}{job.status === "processing" && job.progress > 0 && <div className="progress-track"><span style={{ width: `${job.progress}%` }} /></div>}</div>{job.status === "error" && <button className="button subtle" disabled={loading || retrying} onClick={() => void retryItems([job.assetId])}><RotateCw size={15} />重试</button>}</div>)}</div> : <Empty icon={loading ? <RotateCw size={30} className="spin" /> : <Layers3 size={30} strokeWidth={1.3} />} title={loading ? "正在读取任务" : filter === "error" ? "没有失败任务" : filter === "active" ? "没有进行中的任务" : "暂无处理任务"} description={loading ? undefined : "原件接收与预览处理独立；处理失败可在这里重试。"} />}
    {nextOffset !== null && <div className="load-more"><button className="button" disabled={loading || loadingMore} onClick={loadMore}>{loadingMore && <RotateCw size={15} className="spin" />}{loadingMore ? "正在加载" : "加载更多任务"}<span>{items.length} / {total}</span></button></div>}
  </>;
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
