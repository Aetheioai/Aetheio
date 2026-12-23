/**
 * Catalog search for the model picker: normalisation, fuzzy token scoring,
 * search-index construction and result ranking. Pure functions only, so the
 * popover keeps the state and these rules stay testable and reusable.
 */

import type { AnyProviderId } from '../../config/byokProviders';
import type { CatalogModel } from '../../services/byokModelCatalog';
import { partitionTextModels } from '../../config/modelCapabilities';
import { getProviderDef } from '../../services/providerRegistry';

export const normalize = (s: string) => s.toLowerCase().trim();
export const cleanModelName = (name: string): string => {
  if (!name) return '';
  const cleaned = name.trim();
  // Only strip vendor display prefixes like "OpenAI: GPT-5", never ID suffixes like "vendor/model:free".
  const match = cleaned.match(/^([^:/]+):\s+(.+)$/);
  if (match && match[2].trim()) return match[2].trim();
  return cleaned;
};

const MAX_SEARCH_RESULTS = 80;
const squash = (s: string) => s.replace(/[^a-z0-9]+/g, '');
interface ModelSearchEntry {
  owner: AnyProviderId;
  modelId: string;
  name: string;
  hay: string;
  squashHay: string;
  nameSq: string;
  idSq: string;
  nameLower: string;
  idLower: string;
  ownerLower: string;
  createdAt?: number;
  nonText?: string;
  isCustom?: boolean;
}
const isSubsequence = (needle: string, hay: string): boolean => {
  let i = 0;
  for (let j = 0; j < hay.length && i < needle.length; j++) {
    if (hay.charCodeAt(j) === needle.charCodeAt(i)) i++;
  }
  return i === needle.length;
};
const startsWord = (text: string, needle: string): boolean => {
  let idx = text.indexOf(needle);
  while (idx !== -1) {
    if (idx === 0 || !/[a-z0-9]/.test(text[idx - 1])) return true;
    idx = text.indexOf(needle, idx + 1);
  }
  return false;
};
const toSearchEntry = (
  owner: AnyProviderId,
  model: CatalogModel,
  providerLabel: string,
  isCustom = false
): ModelSearchEntry => {
  // Index the displayed name so OpenRouter's "OpenAI: GPT-5" doesn't outrank OpenAI's own list.
  const displayName = cleanModelName(model.name) || model.name;
  const nameLower = displayName.toLowerCase();
  const idLower = model.id.toLowerCase();
  const ownerLower = providerLabel.toLowerCase();
  const hay = `${nameLower} ${idLower} ${ownerLower}`;
  return {
    owner,
    modelId: model.id,
    name: model.name,
    hay,
    squashHay: squash(hay),
    nameSq: squash(nameLower),
    idSq: squash(idLower),
    nameLower,
    idLower,
    ownerLower,
    createdAt: model.createdAt,
    nonText: model.nonText,
    ...(isCustom ? { isCustom: true } : {}),
  };
};
const scoreToken = (token: string, e: ModelSearchEntry): number => {
  const t = normalize(token);
  const tSq = squash(t);
  if (!t || !tSq) return 0;
  if (e.nameSq === tSq) return 240;
  if (e.idSq === tSq) return 220;
  if (e.nameSq.startsWith(tSq)) return 160;
  if (startsWord(e.nameLower, t)) return 145;
  if (e.idSq.startsWith(tSq)) return 135;
  if (startsWord(e.idLower, t)) return 120;
  if (e.nameSq.includes(tSq)) return 100;
  if (e.idSq.includes(tSq)) return 85;
  if (e.ownerLower === t) return 130;
  if (e.ownerLower.startsWith(t)) return 110;
  if (e.ownerLower.includes(t)) return 55;
  if (tSq.length >= 3 && isSubsequence(tSq, e.squashHay)) return 20;
  return 0;
};
const familyPrefix = (name: string): string => name.toLowerCase().match(/^[a-z]+/)?.[0] ?? '';
const versionParts = (name: string): number[] =>
  (name.match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
const compareModelGeneration = (a: string, b: string): number => {
  const family = familyPrefix(a);
  if (!family || family !== familyPrefix(b)) return 0;
  const va = versionParts(a);
  const vb = versionParts(b);
  for (let i = 0; i < Math.min(va.length, vb.length); i++) {
    if (va[i] !== vb[i]) return vb[i] - va[i];
  }
  return vb.length - va.length;
};

interface CustomModelLike {
  id: string;
  name: string;
}

/**
 * provider -> flat search index (name+id+provider), rebuilt per catalog change.
 * User-added custom models are indexed alongside the fetched catalog.
 */
export function buildSearchIndex(
  searchProviderIds: AnyProviderId[],
  catalogByProvider: Record<string, CatalogModel[]>,
  customModelsByProvider: Record<string, CustomModelLike[]>
): Map<AnyProviderId, ModelSearchEntry[]> {
  const map = new Map<AnyProviderId, ModelSearchEntry[]>();
  const providerIds = new Set<AnyProviderId>(searchProviderIds);
  for (const [pid, models] of Object.entries(customModelsByProvider)) {
    if (models && models.length > 0) {
      providerIds.add(pid as AnyProviderId);
    }
  }
  for (const pid of providerIds) {
    // Non-text models never join the search index - search cannot surface what
    // browse mode refuses to list.
    const rawCustoms = customModelsByProvider[pid] ?? [];
    const customIds = new Set(rawCustoms.map((c) => c.id));
    const label = getProviderDef(pid)?.label ?? '';
    const customEntries = rawCustoms.map((c) =>
      toSearchEntry(pid, { id: c.id, name: c.name || c.id } as CatalogModel, label, true)
    );
    const catalogEntries = partitionTextModels<CatalogModel>(catalogByProvider[pid] ?? [])
      .shown.filter((m) => !customIds.has(m.id))
      .map((m) => toSearchEntry(pid, m, label, false));
    map.set(pid, [...customEntries, ...catalogEntries]);
  }
  return map;
}

/** Flat ranked results across providers - used whenever a query is present. */
export function rankGlobalResults(args: {
  tokens: string[];
  searchIndex: Map<AnyProviderId, ModelSearchEntry[]>;
  pinnedKeys: Set<string>;
  selectionByProvider: Record<string, string>;
}): Array<ModelSearchEntry & { score: number }> {
  const { tokens, searchIndex, pinnedKeys, selectionByProvider } = args;
  if (tokens.length === 0) return [];
  const results: Array<ModelSearchEntry & { score: number }> = [];
  const querySq = squash(tokens.join(' '));
  for (const entries of searchIndex.values()) {
    for (const e of entries) {
      // Belt and braces: the index already excludes non-text models, but the
      // guard costs nothing and survives future index refactors.
      if (e.nonText) continue;
      let total = 0;
      let ok = true;
      for (const tok of tokens) {
        const score = scoreToken(tok, e);
        if (score === 0) { ok = false; break; }
        total += score;
      }
      if (!ok || total === 0) continue;
      // Multi-word queries also reward treating the phrase as one unit:
      // "gpt 5" should beat a model that merely contains both tokens apart.
      if (tokens.length > 1) {
        if (e.nameSq === querySq) total += 160;
        else if (e.idSq === querySq) total += 140;
        else if (e.nameSq.startsWith(querySq)) total += 90;
        else if (e.nameSq.includes(querySq)) total += 60;
        else if (e.idSq.includes(querySq)) total += 45;
      }
      // Pinned and selected models get a small familiarity boost. It stays
      // below a name/id match tier so it can't bury an exact hit.
      if (pinnedKeys.has(`${e.owner}::${e.modelId}`)) total += 15;
      if ((selectionByProvider[e.owner] ?? '') === e.modelId) total += 10;
      results.push({ ...e, score: total });
    }
  }
  results.sort(
    (a, b) =>
      b.score - a.score ||
      // Same relevance tier: newest first. Catalogs without dates fall back to
      // generation comparison, then the familiar alphabetical order.
      (b.createdAt ?? 0) - (a.createdAt ?? 0) ||
      compareModelGeneration(a.name, b.name) ||
      a.name.localeCompare(b.name)
  );
  return results.slice(0, MAX_SEARCH_RESULTS);
}

