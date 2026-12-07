import { api, Asset, AssetPage, MediaGroup } from "./api";

export const GROUP_PAGE_SIZE = 60;

async function bounded<T>(items: T[], concurrency: number, signal: AbortSignal, work: (item: T) => Promise<void>) {
  let cursor = 0;
  let failed = false;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length && !failed) {
      signal.throwIfAborted();
      const item = items[cursor++];
      try { await work(item); }
      catch (error) { failed = true; throw error; }
    }
  }));
  signal.throwIfAborted();
}

export async function loadAssetIds(ids: string[], path: string, signal: AbortSignal): Promise<Asset[]> {
  const items: Asset[] = [];
  const batches: string[][] = [];
  // Keep ID queries below the gateway's ordinary request-line limit.
  for (let offset = 0; offset < ids.length; offset += 60) batches.push(ids.slice(offset, offset + 60));
  await bounded(batches, 2, signal, async batch => {
    const params = new URLSearchParams(path.split("?")[1]);
    params.delete("grouped");
    params.set("ids", batch.join(","));
    params.set("limit", String(batch.length));
    params.set("offset", "0");
    const page = await api<AssetPage>(`assets?${params}`, undefined, undefined, signal);
    items.push(...page.items);
  });
  return items;
}

// Fetch a natural-filename-ordered slice of a group's members on demand without pre-decoding thumbnails.
export async function loadGroupSlice(
  group: MediaGroup,
  known: Map<string, Asset>,
  path: string,
  offset: number,
  limit: number,
  signal: AbortSignal
): Promise<{ items: Asset[]; total: number; nextOffset: number | null }> {
  const slice = group.assetIds.slice(offset, offset + limit);
  const missing = slice.filter(id => !known.has(id));
  const fetched = missing.length ? await loadAssetIds(missing, path, signal) : [];
  const byId = new Map(known);
  for (const asset of fetched) byId.set(asset.id, asset);
  const items = slice.map(id => byId.get(id)).filter((asset): asset is Asset => !!asset);
  const next = offset + slice.length < group.assetIds.length ? offset + slice.length : null;
  return { items, total: group.assetIds.length, nextOffset: next };
}
