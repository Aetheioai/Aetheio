import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Loader2,
  Plus,
  RefreshCw,
  Route,
  Search,
  Star,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { cn } from '../../lib/utils';
import { useCssPresence } from '../../hooks/useCssPresence';
import { useToast } from '../ui/Toast';
import { isProviderReady, getModelDisplayName, useByokStore } from '../../store/useByokStore';
import { useProviderReady } from '../../store/byokSelectors';
import { useChatStore } from '../../store/useChatStore';
import { contextUsagePercent, useContextUsageStore } from '../../store/useContextUsageStore';
import { getProviderDefOrFallback, useAllProviderIds } from '../../services/providerRegistry';
import type { AnyProviderId } from '../../config/byokProviders';
import type { CatalogModel } from '../../services/byokModelCatalog';
import { partitionTextModels } from '../../config/modelCapabilities';
import { ProviderLogo } from './ProviderLogo';
import { ModelPickerShell } from './ModelPickerShell';
import { CustomProviderDialog } from './CustomProviderDialog';
import { formatContextWindow, formatPricePerMillion } from './ProviderRoutingPanel';
import {
  isOpenRouterEndpointAvailable,
  type OpenRouterEndpoint,
} from '../../services/openRouterEndpoints';
import {
  modelDisplayName,
  type SavedModel,
} from './compactModels';
import { buildSearchIndex, normalize, rankGlobalResults } from './modelSearch';
import {
  fetchModelsDevReasoningCatalog,
  fetchOpenRouterReasoningMeta,
  modelHasReasoningSupport,
  reasoningLevelLabel,
  resolveModelReasoningCaps,
  snapReasoningLevel,
  type ReasoningLevel,
} from '../../config/reasoningLevels';
interface CompactModelPickerProps {
  isOpen: boolean;
  onClose: () => void;
  className?: string;
  triggerRef?: React.RefObject<HTMLElement | null>;
  /** Session whose context fill the Context row reports; omitted hides the row. */
  sessionId?: string | null;
}

const MAX_SEARCH_ROWS = 40;
const CATALOG_INITIAL_LIMIT = 24;
const COMPACTED_HOLD_MS = 6000;
/** A row must stay under the pointer this long before its effort flyout opens. */
const MODEL_FLYOUT_OPEN_DELAY_MS = 300;

/** The rail's star pane. Every other pane is a provider id. */
const FAVORITES_PANE = 'favorites';
type PickerPane = typeof FAVORITES_PANE | AnyProviderId;

/** "in/out price · context · uptime" for one OpenRouter upstream. */
function endpointMetaLine(endpoint: OpenRouterEndpoint): string {
  const parts = [
    `${formatPricePerMillion(endpoint.pricing.prompt)} in`,
    `${formatPricePerMillion(endpoint.pricing.completion)} out`,
  ];
  const context = formatContextWindow(endpoint.contextLength);
  if (context) parts.push(context);
  if (endpoint.uptimeLast30m !== undefined && endpoint.uptimeLast30m !== null) {
    parts.push(`${Math.round(endpoint.uptimeLast30m)}% up`);
  }
  return parts.join(' · ');
}

/**
 * One row in the routing list. Two lines on the left (name + price/health),
 * a check on the right, and the same hover treatment as the model rows so the
 * two lists read as one design.
 */
const RoutingRow: React.FC<{
  title: string;
  meta: string;
  selected: boolean;
  disabled?: boolean;
  badge?: string;
  titleAttr?: string;
  onClick: () => void;
}> = ({ title, meta, selected, disabled, badge, titleAttr, onClick }) => (
  <button
    type="button"
    aria-pressed={selected}
    disabled={disabled}
    onClick={onClick}
    title={titleAttr}
    className={cn(
      'flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left',
      disabled ? 'cursor-default opacity-40' : 'cursor-pointer',
      selected ? 'bg-[var(--color-bg-hover)]' : !disabled && 'hover:bg-[var(--color-bg-hover)]/60'
    )}
  >
    <span className="min-w-0 flex-1">
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="truncate text-[12.5px] text-[var(--color-text-primary)]">{title}</span>
        {badge && (
          <span className="shrink-0 font-mono text-[10px] text-[var(--color-text-tertiary)]">
            {badge}
          </span>
        )}
      </span>
      <span className="mt-0.5 block truncate text-[10.5px] leading-snug text-[var(--color-text-tertiary)]">
        {meta}
      </span>
    </span>
    {selected && <Check size={13} strokeWidth={2.4} className="shrink-0" />}
  </button>
);

/** One button in the provider switcher rail (desktop) or pill bar (mobile). */
const RailProviderButton: React.FC<{
  label: string;
  active: boolean;
  dimmed?: boolean;
  compact?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}> = ({ label, active, dimmed, compact, onClick, children }) => (
  <button
    type="button"
    onClick={onClick}
    aria-label={label}
    aria-pressed={active}
    title={label}
    className={cn(
      'flex items-center gap-1.5 rounded-md cursor-pointer transition-colors',
      compact ? 'h-7 shrink-0 px-2 text-[11.5px]' : 'h-7 w-full px-2 text-[11.5px]',
      active
        ? 'bg-[var(--color-bg-hover)] font-medium text-[var(--color-text-primary)]'
        : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)]/60 hover:text-[var(--color-text-primary)]',
      dimmed && !active && 'opacity-55'
    )}
  >
    {children}
    <span className={cn('truncate', compact ? 'max-w-[92px]' : 'min-w-0 flex-1 text-left')}>
      {label}
    </span>
  </button>
);

/**
 * One model row: the name selects, the star pins, and custom models can be removed.
 */
const ModelRow: React.FC<{
  model: SavedModel;
  active: boolean;
  highlighted?: boolean;
  starred: boolean;
  showProvider?: boolean;
  hasFlyout?: boolean;
  alwaysShowRemove?: boolean;
  rowRef?: (el: HTMLDivElement | null) => void;
  onSelect: () => void;
  onToggleStar: () => void;
  onRemove?: () => void;
  onHoverStart?: (el: HTMLDivElement) => void;
  onHoverEnd?: () => void;
}> = ({
  model,
  active,
  highlighted,
  starred,
  showProvider,
  hasFlyout,
  alwaysShowRemove,
  rowRef,
  onSelect,
  onToggleStar,
  onRemove,
  onHoverStart,
  onHoverEnd,
}) => {
  const def = getProviderDefOrFallback(model.provider);
  const label = modelDisplayName(model.name, model.modelId);
  return (
    <div
      ref={rowRef}
      onMouseEnter={(e) => onHoverStart?.(e.currentTarget)}
      onMouseLeave={() => onHoverEnd?.()}
      className={cn(
        'group flex w-full items-center gap-0.5 rounded-lg pl-2 pr-1',
        active || highlighted ? 'bg-[var(--color-bg-hover)]' : 'hover:bg-[var(--color-bg-hover)]/60'
      )}
    >
      <button
        type="button"
        onClick={onSelect}
        title={model.modelId}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 py-1 text-left"
      >
        <ProviderLogo def={def} className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-[12.5px] text-[var(--color-text-primary)]">
          {label}
        </span>
        {model.isCustom && (
          <span className="shrink-0 rounded bg-[var(--color-bg-secondary)] px-1.5 py-0.5 text-[9.5px] font-medium leading-none text-[var(--color-text-tertiary)]">
            Custom
          </span>
        )}
        {showProvider && (
          <span className="shrink-0 text-[10.5px] text-[var(--color-text-tertiary)]">
            {def.shortLabel || def.label}
          </span>
        )}
        {active && <Check size={13} strokeWidth={2.4} className="shrink-0" />}
        {hasFlyout && (
          <ChevronRight
            size={13}
            strokeWidth={2}
            className="shrink-0 text-[var(--color-text-tertiary)] opacity-0 group-hover:opacity-100 transition-opacity"
          />
        )}
      </button>
      {model.isCustom && onRemove && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
          aria-label={`Remove ${label}`}
          title="Remove custom model"
          className={cn(
            'flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] transition-opacity',
            alwaysShowRemove ? 'opacity-70' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
          )}
        >
          <Trash2 size={12} strokeWidth={2} />
        </button>
      )}
      <button
        type="button"
        onClick={onToggleStar}
        aria-pressed={starred}
        aria-label={starred ? `Unstar ${label}` : `Star ${label}`}
        title={starred ? 'Remove from favorites' : 'Add to favorites'}
        className={cn(
          'flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full',
          starred
            ? 'text-[var(--color-text-primary)]'
            : 'text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)]'
        )}
      >
        <Star size={13} strokeWidth={2} className={cn(starred && 'fill-current')} />
      </button>
    </div>
  );
};

/**
 * One small popover for choosing a model and its reasoning effort.
 *
 * A rail of provider logos sits beside the list: the star pane shows the
 * user's pinned models, each provider pane shows its live catalog newest-first
 * — or, when the provider has no key yet, an inline form to connect it without
 * leaving the picker. Typing searches every connected provider at once. Effort,
 * OpenRouter routing and the chat's context fill live in the same card.
 */
export const CompactModelPicker: React.FC<CompactModelPickerProps> = ({
  isOpen,
  onClose,
  className,
  triggerRef,
  sessionId,
}) => {
  const { showToast } = useToast();
  const popoverRef = useRef<HTMLDivElement>(null);
  const flyoutRef = useRef<HTMLDivElement>(null);
  const hoverCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverOpenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const newModelInputRef = useRef<HTMLInputElement>(null);
  const rowRefs = useRef<Array<HTMLDivElement | null>>([]);
  const [isMobile, setIsMobile] = useState(false);
  const [query, setQuery] = useState('');
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const [metaVersion, setMetaVersion] = useState(0);
  const [pane, setPane] = useState<PickerPane>(FAVORITES_PANE);
  const [keyDraft, setKeyDraft] = useState('');
  const [addProviderOpen, setAddProviderOpen] = useState(false);
  const [showUnconfiguredProviders, setShowUnconfiguredProviders] = useState(false);
  const [showAllCatalog, setShowAllCatalog] = useState(false);
  const [addModelOpen, setAddModelOpen] = useState(false);
  const [newModelId, setNewModelId] = useState('');
  const [newModelLabel, setNewModelLabel] = useState('');
  const [hoveredModel, setHoveredModel] = useState<{
    model: SavedModel;
    top: number;
    left: number;
  } | null>(null);
  const [flyoutProviderOpen, setFlyoutProviderOpen] = useState(false);
  const [hoveredEndpoint, setHoveredEndpoint] = useState<{
    endpoint: OpenRouterEndpoint;
    top: number;
    left: number;
  } | null>(null);

  const favorites = useByokStore((state) => state.favorites);
  const activeProvider = useByokStore((state) => state.activeProvider);
  const selectedModel = useByokStore((state) => state.selectedModelByProvider[state.activeProvider] ?? '');
  const selectionByProvider = useByokStore((state) => state.selectedModelByProvider);
  const setSelectedModel = useByokStore((state) => state.setSelectedModelForProvider);
  const setActiveProvider = useByokStore((state) => state.setActiveProvider);
  const toggleFavoriteModel = useByokStore((state) => state.toggleFavoriteModel);
  const catalogs = useByokStore((state) => state.catalogs);
  const catalogStatus = useByokStore((state) => state.catalogStatus);
  const catalogErrors = useByokStore((state) => state.catalogErrors);
  const customModelsByProvider = useByokStore((state) => state.customModelsByProvider);
  const providersState = useByokStore((state) => state.providers);
  const refreshAllCatalogs = useByokStore((state) => state.refreshAllCatalogs);
  const refreshProviderCatalog = useByokStore((state) => state.refreshProviderCatalog);
  const addModelForProvider = useByokStore((state) => state.addModelForProvider);
  const removeModelForProvider = useByokStore((state) => state.removeModelForProvider);
  const commitProviderKey = useByokStore((state) => state.commitProviderKey);
  const validateProviderKey = useByokStore((state) => state.validateProviderKey);
  const allProviderIds = useAllProviderIds();

  /* ── OpenRouter provider routing ──────────────────────────────────────────
   * One OpenRouter model can be served by many upstreams, each with its own
   * price and health. The list is per model and cached in the store for 10
   * minutes, so opening the picker costs at most one fetch per model. */
  const endpointsByModel = useByokStore((state) => state.openRouterEndpointsByModel);
  const endpointStatusByModel = useByokStore((state) => state.openRouterEndpointStatus);
  const endpointErrorByModel = useByokStore((state) => state.openRouterEndpointErrors);
  const pinnedEndpointByModel = useByokStore((state) => state.selectedEndpointByModel);
  const refreshEndpoints = useByokStore((state) => state.refreshOpenRouterEndpoints);
  const setPinnedEndpoint = useByokStore((state) => state.setSelectedEndpointForModel);
  const [routingOpen, setRoutingOpen] = useState(false);

  const reasoningLevel = useChatStore((state) => state.reasoningLevel);
  const setReasoningLevel = useChatStore((state) => state.setReasoningLevel);

  const usageEntry = useContextUsageStore((state) =>
    sessionId ? state.sessions[sessionId] : undefined
  );
  const usagePercent = contextUsagePercent(usageEntry);
  const compacting = usageEntry?.compacting === true;
  const compactedAt = usageEntry?.compactedAt ?? 0;
  const [holdCompacted, setHoldCompacted] = useState(false);

  useEffect(() => {
    if (!compactedAt) {
      setHoldCompacted(false);
      return;
    }
    setHoldCompacted(true);
    const timer = setTimeout(() => setHoldCompacted(false), COMPACTED_HOLD_MS);
    return () => clearTimeout(timer);
  }, [compactedAt]);
  const justCompacted = !compacting && holdCompacted;

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 639px)');
    const update = () => setIsMobile(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    if (isOpen) {
      const hasFavorites = favorites.length > 0;
      const hasCustomModels = Object.values(customModelsByProvider).some(
        (list) => (list?.length ?? 0) > 0
      );
      setQuery('');
      setHighlightedIndex(-1);
      setRoutingOpen(false);
      setPane(hasFavorites || hasCustomModels ? FAVORITES_PANE : activeProvider);
      setKeyDraft('');
      setAddProviderOpen(false);
      setShowUnconfiguredProviders(false);
      setShowAllCatalog(false);
      setAddModelOpen(false);
      setNewModelId('');
      setNewModelLabel('');
      setHoveredModel(null);
      setFlyoutProviderOpen(false);
      setHoveredEndpoint(null);
      if (!isMobile) {
        const rafId = requestAnimationFrame(() => searchInputRef.current?.focus());
        return () => cancelAnimationFrame(rafId);
      }
    }
    // Intentionally only run on open/close transitions, not while browsing inside the picker.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, isMobile]);

  useEffect(() => {
    setHighlightedIndex(query.trim() ? 0 : -1);
  }, [query, pane]);

  useEffect(() => {
    setShowAllCatalog(false);
    setAddModelOpen(false);
    setNewModelId('');
    setNewModelLabel('');
  }, [pane]);

  // A custom provider deleted while its pane is open would render a fallback
  // def; snap back to favorites instead.
  useEffect(() => {
    if (pane !== FAVORITES_PANE && !allProviderIds.includes(pane)) setPane(FAVORITES_PANE);
  }, [allProviderIds, pane]);

  // Catalogs and reasoning metadata are TTL-guarded in their fetchers, so
  // opening the picker costs at most one network round per provider.
  useEffect(() => {
    if (!isOpen) return;
    void refreshAllCatalogs().catch(() => {});
  }, [isOpen, refreshAllCatalogs]);

  // A pane opened before its provider ever fetched (custom provider just
  // connected outside this picker) pulls its catalog on first view.
  const paneProvider = pane === FAVORITES_PANE ? null : pane;
  const paneReady = useProviderReady(paneProvider);
  useEffect(() => {
    if (!isOpen || !paneProvider || !paneReady) return;
    if (catalogs[paneProvider]?.length) return;
    if ((catalogStatus[paneProvider] ?? 'idle') !== 'idle') return;
    void refreshProviderCatalog(paneProvider).catch(() => {});
  }, [isOpen, paneProvider, paneReady, catalogs, catalogStatus, refreshProviderCatalog]);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    const loads: Promise<unknown>[] = [fetchModelsDevReasoningCatalog()];
    if (activeProvider === 'openrouter') {
      loads.push(fetchOpenRouterReasoningMeta());
      // Resolves the pinned endpoint's provider name and makes expanding the
      // routing list instant. TTL-guarded in the store.
      if (selectedModel) loads.push(refreshEndpoints(selectedModel));
    }
    Promise.allSettled(loads).then(() => {
      if (!cancelled) setMetaVersion((version) => version + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [isOpen, activeProvider, selectedModel, refreshEndpoints]);

  useEffect(() => {
    if (!isOpen || isMobile) return;
    const onDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node;
      if (target instanceof Element && target.closest('[role="dialog"], [aria-modal="true"], [data-model-picker-flyout="true"]')) return;
      if (popoverRef.current?.contains(target)) return;
      if (triggerRef?.current?.contains(target)) return;
      onClose();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [isOpen, isMobile, onClose, triggerRef]);

  useEffect(() => {
    if (!isOpen || !isMobile) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, [isOpen, isMobile]);

  // The mobile sheet's exit is 170ms; the desktop popover's is 150ms. Holding
  // the node for the shorter window cut the sheet animation off mid-slide.
  const { mounted, exiting } = useCssPresence(isOpen, isMobile ? 170 : 150);

  const customModelKeySet = useMemo(() => {
    const keys = new Set<string>();
    for (const [provider, models] of Object.entries(customModelsByProvider)) {
      for (const model of models ?? []) {
        keys.add(`${provider}::${model.id}`);
      }
    }
    return keys;
  }, [customModelsByProvider]);

  // The Favorites pane lists only models the user actually starred — the
  // current selection is not implicitly a favorite. Wherever it appears
  // (provider pane, search), the check mark marks it.
  const favoriteRows = useMemo<SavedModel[]>(
    () =>
      favorites.map((favorite) => ({
        provider: favorite.provider,
        modelId: favorite.modelId,
        name: favorite.name || getModelDisplayName(favorite.modelId) || favorite.modelId,
        isCustom: customModelKeySet.has(`${favorite.provider}::${favorite.modelId}`),
      })),
    [favorites, customModelKeySet]
  );

  const allCustomRows = useMemo<SavedModel[]>(() => {
    const seenProviders = new Set<AnyProviderId>();
    const orderedProviders: AnyProviderId[] = [];
    for (const pid of allProviderIds) {
      seenProviders.add(pid);
      orderedProviders.push(pid);
    }
    for (const pid of Object.keys(customModelsByProvider) as AnyProviderId[]) {
      if (!seenProviders.has(pid)) orderedProviders.push(pid);
    }
    const list: SavedModel[] = [];
    for (const pid of orderedProviders) {
      for (const model of customModelsByProvider[pid] ?? []) {
        list.push({
          provider: pid,
          modelId: model.id,
          name: model.name || model.id,
          isCustom: true,
        });
      }
    }
    return list;
  }, [allProviderIds, customModelsByProvider]);

  /* ── Universal search ────────────────────────────────────────────────────
   * Every connected provider takes part, not just the pane in view. The index
   * is rebuilt per catalog change and the deferred query keeps typing smooth. */
  const deferredQuery = useDeferredValue(query);
  const tokens = useMemo(
    () => normalize(deferredQuery).split(/\s+/).filter(Boolean),
    [deferredQuery]
  );
  const isSearching = tokens.length > 0;

  const readyProviders = useMemo(
    () => new Set(allProviderIds.filter((providerId) => isProviderReady(providerId))),
    // providersState is a dependency because isProviderReady reads it via getState.
    [allProviderIds, providersState]
  );

  const { configuredProviderIds, unconfiguredProviderIds } = useMemo(() => {
    const configured: AnyProviderId[] = [];
    const unconfigured: AnyProviderId[] = [];
    for (const pid of allProviderIds) {
      if (readyProviders.has(pid) || (customModelsByProvider[pid]?.length ?? 0) > 0) {
        configured.push(pid);
      } else {
        unconfigured.push(pid);
      }
    }
    return { configuredProviderIds: configured, unconfiguredProviderIds: unconfigured };
  }, [allProviderIds, readyProviders, customModelsByProvider]);

  const pinnedKeys = useMemo(
    () => new Set(favorites.map((favorite) => `${favorite.provider}::${favorite.modelId}`)),
    [favorites]
  );

  const searchIndex = useMemo(
    () => buildSearchIndex([...readyProviders], catalogs, customModelsByProvider),
    [readyProviders, catalogs, customModelsByProvider]
  );

  const searchResults = useMemo(
    () =>
      isSearching
        ? rankGlobalResults({ tokens, searchIndex, pinnedKeys, selectionByProvider })
            .slice(0, MAX_SEARCH_ROWS)
            .map((entry) => ({
              provider: entry.owner,
              modelId: entry.modelId,
              name: entry.name,
              isCustom: entry.isCustom,
            }))
        : [],
    [isSearching, tokens, searchIndex, pinnedKeys, selectionByProvider]
  );

  const favoritesMultiProvider = useMemo(
    () => new Set(favoriteRows.map((model) => model.provider)).size > 1,
    [favoriteRows]
  );

  const customMultiProvider = useMemo(
    () => new Set(allCustomRows.map((model) => model.provider)).size > 1,
    [allCustomRows]
  );

  /* ── Provider pane list: custom models first, then the live catalog
   * newest-first, capped initially so large catalogs stay fast. ──────────── */
  const { providerCustomRows, providerCatalogRows } = useMemo<{
    providerCustomRows: SavedModel[];
    providerCatalogRows: SavedModel[];
  }>(() => {
    if (!paneProvider) return { providerCustomRows: [], providerCatalogRows: [] };
    const handAdded: SavedModel[] = (customModelsByProvider[paneProvider] ?? []).map((model) => ({
      provider: paneProvider,
      modelId: model.id,
      name: model.name || model.id,
      isCustom: true,
    }));
    const seen = new Set(handAdded.map((model) => model.modelId));
    const catalog = partitionTextModels<CatalogModel>(catalogs[paneProvider] ?? []).shown
      .filter((model) => !seen.has(model.id))
      .map((model) => ({
        provider: paneProvider,
        modelId: model.id,
        name: model.name || model.id,
        createdAt: model.createdAt ?? 0,
      }))
      .sort((a, b) => b.createdAt - a.createdAt || a.name.localeCompare(b.name));
    return { providerCustomRows: handAdded, providerCatalogRows: catalog };
  }, [paneProvider, customModelsByProvider, catalogs]);

  const visibleCatalogRows = useMemo(
    () =>
      showAllCatalog
        ? providerCatalogRows
        : providerCatalogRows.slice(0, CATALOG_INITIAL_LIMIT),
    [showAllCatalog, providerCatalogRows]
  );
  const hasMoreCatalog = !showAllCatalog && providerCatalogRows.length > CATALOG_INITIAL_LIMIT;
  const providerRows = useMemo(
    () => [...providerCustomRows, ...visibleCatalogRows],
    [providerCustomRows, visibleCatalogRows]
  );

  const rows: SavedModel[] = isSearching
    ? searchResults
    : pane === FAVORITES_PANE
      ? [...favoriteRows, ...allCustomRows]
      : providerRows;

  const caps = useMemo(
    () => resolveModelReasoningCaps(activeProvider, selectedModel),
    [activeProvider, selectedModel, metaVersion]
  );
  const hasSupport = modelHasReasoningSupport(caps);
  const storedIsAuto = reasoningLevel === 'auto';
  const effectiveLevel = useMemo(
    () => snapReasoningLevel(reasoningLevel, hasSupport ? caps.levels : []),
    [reasoningLevel, hasSupport, caps.levels]
  );
  const effortLabel = storedIsAuto ? 'Auto' : reasoningLevelLabel(effectiveLevel, caps.mode);
  const effortOptions: ReasoningLevel[] = ['auto', ...caps.levels.filter((level) => level !== 'auto')];
  const effortIndex = Math.max(0, effortOptions.indexOf(storedIsAuto ? 'auto' : effectiveLevel));
  const effortPercent =
    effortOptions.length > 1 ? (effortIndex / (effortOptions.length - 1)) * 100 : 100;

  const isOpenRouterModel = activeProvider === 'openrouter' && Boolean(selectedModel);
  // Routing belongs to the model already in the composer, so it steps aside
  // while the reader is searching for a different one.
  const routingVisible = isOpenRouterModel && !isSearching;
  const endpoints = isOpenRouterModel ? endpointsByModel[selectedModel] ?? [] : [];
  const endpointStatus = isOpenRouterModel ? endpointStatusByModel[selectedModel] ?? 'idle' : 'idle';
  const endpointError = isOpenRouterModel ? endpointErrorByModel[selectedModel] ?? null : null;
  const pinnedTag = isOpenRouterModel ? pinnedEndpointByModel[selectedModel] ?? '' : '';
  const pinnedEndpoint = pinnedTag
    ? endpoints.find((endpoint) => endpoint.tag === pinnedTag)
    : undefined;
  const routingLabel = pinnedTag ? pinnedEndpoint?.providerName || pinnedTag : 'Auto';

  const toggleRouting = () => {
    if (!routingOpen && endpointStatus === 'idle' && selectedModel) {
      void refreshEndpoints(selectedModel);
    }
    setRoutingOpen((open) => !open);
  };

  const selectModel = (model: SavedModel) => {
    setSelectedModel(model.provider, model.modelId);
    setActiveProvider(model.provider);
    if (!isProviderReady(model.provider)) {
      const label = getProviderDefOrFallback(model.provider).label;
      showToast(`Add your ${label} API key to use ${model.name}.`, 'info');
    }
    // Stay open: picking a model is often followed by pinning another model or
    // changing effort in the same panel. Close with Escape, the trigger, or a
    // click outside.
  };

  const cancelHoverClose = useCallback(() => {
    if (hoverCloseTimerRef.current) {
      clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  const cancelHoverOpen = useCallback(() => {
    if (hoverOpenTimerRef.current) {
      clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
  }, []);

  const scheduleHoverClose = useCallback(() => {
    cancelHoverClose();
    cancelHoverOpen();
    hoverCloseTimerRef.current = setTimeout(() => {
      setHoveredModel(null);
      setHoveredEndpoint(null);
    }, 120);
  }, [cancelHoverClose, cancelHoverOpen]);

  useEffect(() => () => {
    cancelHoverClose();
    cancelHoverOpen();
  }, [cancelHoverClose, cancelHoverOpen]);

  const handleRowHoverStart = useCallback(
    (model: SavedModel, rowEl: HTMLDivElement) => {
      if (isMobile) return;
      cancelHoverClose();
      cancelHoverOpen();

      // Moving across rows while scrolling should not flash a flyout for every
      // model that passes under the pointer. Drop the previous one immediately,
      // then wait for the pointer to settle before opening the next.
      setHoveredModel((prev) => {
        if (
          prev &&
          (prev.model.provider !== model.provider || prev.model.modelId !== model.modelId)
        ) {
          setFlyoutProviderOpen(false);
          setHoveredEndpoint(null);
          return null;
        }
        return prev;
      });

      hoverOpenTimerRef.current = setTimeout(() => {
        hoverOpenTimerRef.current = null;
        const popoverRect = popoverRef.current?.getBoundingClientRect();
        const rowRect = rowEl.getBoundingClientRect();
        const flyoutWidth = 152;
        const preferredLeft = (popoverRect?.right ?? rowRect.right) + 6;
        const left =
          preferredLeft + flyoutWidth > window.innerWidth - 8
            ? Math.max(8, (popoverRect?.left ?? rowRect.left) - flyoutWidth - 6)
            : preferredLeft;
        const top = Math.max(12, Math.min(rowRect.top - 6, window.innerHeight - 420));
        setHoveredModel((prev) => {
          if (
            prev?.model.provider === model.provider &&
            prev?.model.modelId === model.modelId
          ) {
            return prev;
          }
          setFlyoutProviderOpen(false);
          setHoveredEndpoint(null);
          return { model, top, left };
        });
        if (model.provider === 'openrouter' && (endpointStatusByModel[model.modelId] ?? 'idle') === 'idle') {
          void refreshEndpoints(model.modelId);
        }
      }, MODEL_FLYOUT_OPEN_DELAY_MS);
    },
    [isMobile, cancelHoverClose, cancelHoverOpen, endpointStatusByModel, refreshEndpoints]
  );

  const handleModelListScroll = useCallback(() => {
    cancelHoverOpen();
    setHoveredModel(null);
    setHoveredEndpoint(null);
    setFlyoutProviderOpen(false);
  }, [cancelHoverOpen]);

  const toggleStar = (model: SavedModel) => {
    toggleFavoriteModel(model.provider, model.modelId, modelDisplayName(model.name, model.modelId));
  };

  const paneDef = paneProvider ? getProviderDefOrFallback(paneProvider) : null;
  const paneKeyState = useByokStore((state) =>
    paneProvider ? state.providers[paneProvider] : undefined
  );
  const paneValidating = paneKeyState?.validationStatus === 'validating';
  const paneKeyError = paneKeyState?.validationStatus === 'invalid' ? paneKeyState.validationError : null;

  const connectProvider = async () => {
    if (!paneProvider) return;
    const key = keyDraft.trim();
    if (!key || paneValidating) return;
    const ok = await validateProviderKey(paneProvider, key);
    if (ok) {
      const info = useByokStore.getState().providers[paneProvider]?.keyInfo ?? null;
      commitProviderKey(paneProvider, key, info);
      setKeyDraft('');
    }
  };

  const handleAddCustomModel = () => {
    if (!paneProvider) return;
    const id = newModelId.trim();
    if (!id) return;
    const label = newModelLabel.trim();
    addModelForProvider(paneProvider, id, label || undefined);
    setNewModelId('');
    setNewModelLabel('');
    setAddModelOpen(false);
  };

  const hoveredCaps = useMemo(() => {
    if (!hoveredModel) return null;
    void metaVersion;
    return resolveModelReasoningCaps(hoveredModel.model.provider, hoveredModel.model.modelId);
  }, [hoveredModel, metaVersion]);

  if (!mounted) return null;

  const renderModelRow = (
    model: SavedModel,
    idx: number,
    keyPrefix: string,
    showProvider: boolean
  ) => (
    <ModelRow
      key={`${keyPrefix}::${model.provider}::${model.modelId}`}
      model={model}
      active={model.provider === activeProvider && model.modelId === selectedModel}
      highlighted={idx === highlightedIndex}
      starred={pinnedKeys.has(`${model.provider}::${model.modelId}`)}
      showProvider={showProvider}
      hasFlyout={!isMobile}
      alwaysShowRemove={isMobile}
      rowRef={(el) => {
        rowRefs.current[idx] = el;
      }}
      onSelect={() => selectModel({ ...model, name: modelDisplayName(model.name, model.modelId) })}
      onToggleStar={() => toggleStar(model)}
      onRemove={
        model.isCustom
          ? () => removeModelForProvider(model.provider, model.modelId)
          : undefined
      }
      onHoverStart={(el) => handleRowHoverStart(model, el)}
      onHoverEnd={scheduleHoverClose}
    />
  );

  const isEmptyProviderOk =
    Boolean(paneProvider) &&
    paneReady &&
    providerCustomRows.length === 0 &&
    providerCatalogRows.length === 0 &&
    (catalogStatus[paneProvider!] ?? 'idle') === 'ok';

  const paneList = (
    <>
      {isSearching && (
        <>
          {rows.length > 0 ? (
            <>
              <p className="px-2 py-1 text-[10.5px] font-medium text-[var(--color-text-tertiary)]">
                All models
              </p>
              {rows.map((model, idx) => renderModelRow(model, idx, 'search', true))}
            </>
          ) : (
            <p className="px-3 py-5 text-center text-[11.5px] text-[var(--color-text-tertiary)]">
              No matching models.
            </p>
          )}
        </>
      )}

      {!isSearching && pane === FAVORITES_PANE && (
        <>
          {favoriteRows.length > 0 && (
            <>
              {allCustomRows.length > 0 && (
                <p className="px-2 py-1 text-[10.5px] font-medium text-[var(--color-text-tertiary)]">
                  Favorites
                </p>
              )}
              {favoriteRows.map((model, idx) =>
                renderModelRow(model, idx, 'fav', favoritesMultiProvider)
              )}
            </>
          )}

          {allCustomRows.length > 0 && (
            <div className={cn(favoriteRows.length > 0 && 'mt-1.5 border-t border-[var(--color-border-subtle)] pt-1')}>
              <p className="px-2 py-1 text-[10.5px] font-medium text-[var(--color-text-tertiary)]">
                Custom
              </p>
              {allCustomRows.map((model, idx) =>
                renderModelRow(
                  model,
                  favoriteRows.length + idx,
                  'custom',
                  customMultiProvider || favoriteRows.length > 0
                )
              )}
            </div>
          )}

          {favoriteRows.length === 0 && allCustomRows.length === 0 && (
            <div className="px-3 py-5 text-center">
              <p className="text-[12.5px] font-medium text-[var(--color-text-primary)]">
                No starred models yet
              </p>
              <p className="mt-1 text-[11.5px] leading-snug text-[var(--color-text-tertiary)]">
                Star a model to keep it one click away.
              </p>
            </div>
          )}
        </>
      )}

      {!isSearching && paneProvider && (
        <>
          {!paneReady && paneDef && (
            <div className="flex flex-col items-center px-4 py-5 text-center">
              <ProviderLogo def={paneDef} className="size-8 shrink-0" />
              <p className="mt-2 text-[13px] font-medium text-[var(--color-text-primary)]">
                {paneDef.label}
              </p>
              <p className="mt-1 text-[11.5px] leading-snug text-[var(--color-text-tertiary)]">
                Paste your API key to browse its models.
              </p>
              <div className="mt-3 flex w-full gap-1.5">
                <input
                  type="password"
                  value={keyDraft}
                  onChange={(event) => setKeyDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      void connectProvider();
                    }
                  }}
                  placeholder={paneDef.keyPlaceholder}
                  aria-label={`${paneDef.label} API key`}
                  autoComplete="off"
                  spellCheck={false}
                  className="h-8 min-w-0 flex-1 rounded-lg border border-transparent bg-[var(--color-bg-secondary)] px-2.5 text-[12px] text-[var(--color-text-primary)] outline-none placeholder:text-[var(--color-text-tertiary)] focus:border-[var(--color-border-strong)]"
                />
                <button
                  type="button"
                  onClick={() => void connectProvider()}
                  disabled={!keyDraft.trim() || paneValidating}
                  className="flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-[var(--color-text-primary)] px-3 text-[11.5px] font-medium text-[var(--color-bg-primary)] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                >
                  {paneValidating && <Loader2 size={11} className="animate-spin" />}
                  Connect
                </button>
              </div>
              {paneKeyError && (
                <div className="mt-2.5 flex w-full items-start gap-1.5 rounded-lg bg-[var(--color-bg-secondary)] px-2 py-1.5 text-left">
                  <TriangleAlert size={12} className="mt-px shrink-0 text-[var(--color-text-secondary)]" />
                  <p className="min-w-0 flex-1 text-[11px] leading-snug text-[var(--color-text-secondary)]">
                    {paneKeyError}
                  </p>
                </div>
              )}
              {paneDef.getKeyUrl && (
                <a
                  href={paneDef.getKeyUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-2.5 text-[11px] font-medium text-[var(--color-text-secondary)] underline underline-offset-2 hover:text-[var(--color-text-primary)]"
                >
                  Get a {paneDef.label} key
                </a>
              )}
            </div>
          )}

          {paneReady && (
            <>
              <div className="flex items-center justify-between gap-2 px-2 pb-1 pt-0.5">
                <span className="truncate text-[11px] font-medium text-[var(--color-text-secondary)]">
                  {paneDef?.label}
                </span>
                {!isEmptyProviderOk && (
                  <button
                    type="button"
                    onClick={() => {
                      setAddModelOpen((open) => {
                        const next = !open;
                        if (next) requestAnimationFrame(() => newModelInputRef.current?.focus());
                        return next;
                      });
                    }}
                    className="flex shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)]/60 hover:text-[var(--color-text-primary)]"
                  >
                    {addModelOpen ? (
                      'Cancel'
                    ) : (
                      <>
                        <Plus size={11} strokeWidth={2.2} />
                        Add model ID
                      </>
                    )}
                  </button>
                )}
              </div>

              {(addModelOpen || isEmptyProviderOk) && (
                <div className="mx-1 mb-1.5 rounded-lg border border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)]/60 p-1.5">
                  {isEmptyProviderOk && (
                    <p className="mb-1.5 px-0.5 text-[11px] leading-snug text-[var(--color-text-tertiary)]">
                      No catalog models found. Add a model ID below.
                    </p>
                  )}
                  <div className="flex flex-col gap-1">
                    <input
                      ref={newModelInputRef}
                      type="text"
                      value={newModelId}
                      onChange={(event) => setNewModelId(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                          event.preventDefault();
                          handleAddCustomModel();
                        } else if (event.key === 'Escape' && !isEmptyProviderOk) {
                          event.stopPropagation();
                          setAddModelOpen(false);
                        }
                      }}
                      placeholder="Model ID"
                      aria-label="Custom model ID"
                      spellCheck={false}
                      autoComplete="off"
                      className="h-7 w-full rounded-md border border-transparent bg-[var(--color-bg-elevated)] px-2 text-[11.5px] text-[var(--color-text-primary)] outline-none placeholder:text-[var(--color-text-tertiary)] focus:border-[var(--color-border-strong)]"
                    />
                    <div className="flex items-center gap-1">
                      <input
                        type="text"
                        value={newModelLabel}
                        onChange={(event) => setNewModelLabel(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                            event.preventDefault();
                            handleAddCustomModel();
                          } else if (event.key === 'Escape' && !isEmptyProviderOk) {
                            event.stopPropagation();
                            setAddModelOpen(false);
                          }
                        }}
                        placeholder="Label (optional)"
                        aria-label="Custom model label"
                        className="h-7 min-w-0 flex-1 rounded-md border border-transparent bg-[var(--color-bg-elevated)] px-2 text-[11.5px] text-[var(--color-text-primary)] outline-none placeholder:text-[var(--color-text-tertiary)] focus:border-[var(--color-border-strong)]"
                      />
                      <button
                        type="button"
                        onClick={handleAddCustomModel}
                        disabled={!newModelId.trim()}
                        className="h-7 shrink-0 cursor-pointer rounded-md bg-[var(--color-text-primary)] px-2.5 text-[11px] font-medium text-[var(--color-bg-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        Add
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {providerCustomRows.length > 0 && (
                <div>
                  <p className="px-2 py-0.5 text-[10.5px] font-medium text-[var(--color-text-tertiary)]">
                    Custom
                  </p>
                  {providerCustomRows.map((model, idx) =>
                    renderModelRow(model, idx, 'p-custom', false)
                  )}
                </div>
              )}

              {visibleCatalogRows.length > 0 && (
                <div className={cn(providerCustomRows.length > 0 && 'mt-1 border-t border-[var(--color-border-subtle)] pt-1')}>
                  <p className="px-2 py-0.5 text-[10.5px] font-medium text-[var(--color-text-tertiary)]">
                    Catalog
                  </p>
                  {visibleCatalogRows.map((model, idx) =>
                    renderModelRow(model, providerCustomRows.length + idx, 'p-catalog', false)
                  )}
                  {hasMoreCatalog && (
                    <button
                      type="button"
                      onClick={() => setShowAllCatalog(true)}
                      className="mt-1 w-full cursor-pointer rounded-md py-1 text-center text-[11px] font-medium text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)]/60 hover:text-[var(--color-text-primary)]"
                    >
                      Show all ({providerCatalogRows.length})
                    </button>
                  )}
                </div>
              )}

              {(catalogStatus[paneProvider] ?? 'idle') === 'loading' &&
                providerCustomRows.length === 0 &&
                providerCatalogRows.length === 0 && (
                  <div className="flex items-center justify-center gap-2 px-2 py-5 text-[11.5px] text-[var(--color-text-tertiary)]">
                    <Loader2 size={11} className="animate-spin" />
                    Loading models…
                  </div>
                )}

              {(catalogStatus[paneProvider] ?? 'idle') === 'error' &&
                providerCatalogRows.length === 0 && (
                  <div className="mx-1 mt-1 flex items-start gap-2 rounded-lg bg-[var(--color-bg-secondary)] px-2 py-2 text-[11px] text-[var(--color-text-tertiary)]">
                    <TriangleAlert size={12} className="mt-px shrink-0" />
                    <div className="min-w-0 flex-1">
                      <p className="leading-snug">{catalogErrors[paneProvider] || 'Could not fetch models.'}</p>
                      <button
                        type="button"
                        onClick={() => void refreshProviderCatalog(paneProvider, undefined, true)}
                        className="mt-1 font-medium text-[var(--color-text-primary)] underline underline-offset-2 cursor-pointer"
                      >
                        Try again
                      </button>
                    </div>
                  </div>
                )}
            </>
          )}
        </>
      )}
    </>
  );

  const favoritesRailButton = (
    <RailProviderButton
      label="Favorites"
      active={pane === FAVORITES_PANE}
      compact={isMobile}
      onClick={() => setPane(FAVORITES_PANE)}
    >
      <Star size={13} strokeWidth={2} className={cn('shrink-0', pane === FAVORITES_PANE && 'fill-current')} />
    </RailProviderButton>
  );

  const renderProviderButtons = (ids: AnyProviderId[], dimmed: boolean) =>
    ids.map((providerId) => {
      const def = getProviderDefOrFallback(providerId);
      return (
        <RailProviderButton
          key={providerId}
          label={def.label}
          active={pane === providerId}
          dimmed={dimmed}
          compact={isMobile}
          onClick={() => setPane(providerId)}
        >
          <ProviderLogo def={def} className="size-3.5 shrink-0" />
        </RailProviderButton>
      );
    });

  const showUnconfiguredList = showUnconfiguredProviders || configuredProviderIds.length === 0;

  const addProviderRailButton = (
    <RailProviderButton
      label="Add provider"
      active={false}
      compact={isMobile}
      onClick={() => setAddProviderOpen(true)}
    >
      <Plus size={13} strokeWidth={2} className="shrink-0" />
    </RailProviderButton>
  );

  const body = (
    <>
      <div className="px-2 pb-1 pt-2.5">
        <div className="relative flex items-center">
          <Search
            size={12}
            className="pointer-events-none absolute left-2.5 text-[var(--color-text-tertiary)]"
          />
          <input
            ref={searchInputRef}
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'ArrowDown' && rows.length > 0) {
                event.preventDefault();
                setHighlightedIndex((prev) => {
                  const next = prev < 0 ? 0 : (prev + 1) % rows.length;
                  rowRefs.current[next]?.scrollIntoView({ block: 'nearest' });
                  return next;
                });
                return;
              }
              if (event.key === 'ArrowUp' && rows.length > 0) {
                event.preventDefault();
                setHighlightedIndex((prev) => {
                  const next = prev <= 0 ? rows.length - 1 : prev - 1;
                  rowRefs.current[next]?.scrollIntoView({ block: 'nearest' });
                  return next;
                });
                return;
              }
              if (event.key !== 'Enter') return;
              if (rows.length === 0) return;
              const chosen =
                highlightedIndex >= 0 && highlightedIndex < rows.length
                  ? rows[highlightedIndex]
                  : isSearching
                    ? rows[0]
                    : null;
              if (!chosen) return;
              event.preventDefault();
              selectModel({
                ...chosen,
                name: modelDisplayName(chosen.name, chosen.modelId),
              });
            }}
            placeholder="Search all providers"
            aria-label="Search models across providers"
            className="h-7 w-full rounded-full border border-transparent bg-[var(--color-bg-secondary)] pl-7 pr-3 text-[12px] text-[var(--color-text-primary)] outline-none placeholder:text-[var(--color-text-tertiary)] focus:border-[var(--color-border-strong)]"
          />
        </div>
      </div>

      {isMobile ? (
        <>
          <div className="flex shrink-0 items-center gap-1 overflow-x-auto no-scrollbar border-b border-[var(--color-border-subtle)] px-2 py-1.5">
            {favoritesRailButton}
            <span className="h-5 w-px shrink-0 bg-[var(--color-border-subtle)]" />
            {renderProviderButtons(configuredProviderIds, false)}
            {unconfiguredProviderIds.length > 0 && configuredProviderIds.length > 0 && (
              <button
                type="button"
                onClick={() => setShowUnconfiguredProviders((prev) => !prev)}
                className="flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)]/60 hover:text-[var(--color-text-primary)]"
              >
                <span>{showUnconfiguredProviders ? 'Less' : `More (${unconfiguredProviderIds.length})`}</span>
                <ChevronDown
                  size={11}
                  className={cn('transition-transform duration-150', showUnconfiguredProviders && 'rotate-180')}
                />
              </button>
            )}
            {showUnconfiguredList && renderProviderButtons(unconfiguredProviderIds, true)}
            <span className="h-5 w-px shrink-0 bg-[var(--color-border-subtle)]" />
            {addProviderRailButton}
          </div>
          <div
            onScroll={handleModelListScroll}
            className={cn(
              'overflow-y-auto overscroll-contain custom-scrollbar p-1.5',
              routingVisible && routingOpen ? 'max-h-[168px]' : 'max-h-[260px]'
            )}
          >
            {paneList}
          </div>
        </>
      ) : (
        <div className="flex h-[280px] min-h-0 overflow-hidden">
          <div className="flex w-[132px] shrink-0 flex-col min-h-0 border-r border-[var(--color-border-subtle)]">
            <div className="px-1 pt-1">
              {favoritesRailButton}
            </div>
            <span className="mx-2 my-1 h-px bg-[var(--color-border-subtle)]" />
            <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto no-scrollbar px-1 py-0.5">
              {renderProviderButtons(configuredProviderIds, false)}
              {unconfiguredProviderIds.length > 0 && configuredProviderIds.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShowUnconfiguredProviders((prev) => !prev)}
                  className="mt-1 flex h-6 w-full shrink-0 cursor-pointer items-center justify-between rounded-md px-2 text-[10.5px] font-medium text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)]/60 hover:text-[var(--color-text-primary)]"
                >
                  <span>{showUnconfiguredProviders ? 'Hide unconfigured' : `More (${unconfiguredProviderIds.length})`}</span>
                  <ChevronDown
                    size={11}
                    className={cn('shrink-0 transition-transform duration-150', showUnconfiguredProviders && 'rotate-180')}
                  />
                </button>
              )}
              {showUnconfiguredList && renderProviderButtons(unconfiguredProviderIds, true)}
            </div>
            <div className="border-t border-[var(--color-border-subtle)] p-1">
              {addProviderRailButton}
            </div>
          </div>
          <div
            onScroll={handleModelListScroll}
            className="min-w-0 flex-1 overflow-y-auto overscroll-contain custom-scrollbar p-1.5"
          >
            {paneList}
          </div>
        </div>
      )}

      {usageEntry && usagePercent != null && (
        <div className="border-t border-[var(--color-border-subtle)] px-3 py-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-medium text-[var(--color-text-tertiary)]">Context</span>
            <span
              title={`${usageEntry.usedTokens.toLocaleString('en-US')} of ${usageEntry.windowTokens.toLocaleString('en-US')} context tokens used`}
              className="font-mono text-[11px] tabular-nums text-[var(--color-text-secondary)]"
            >
              {compacting
                ? 'Compacting…'
                : justCompacted
                  ? `Compacted · ${usagePercent}%`
                  : `${usagePercent}% of ${formatContextWindow(usageEntry.windowTokens) || usageEntry.windowTokens.toLocaleString('en-US')}`}
            </span>
          </div>
          <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-[var(--color-bg-secondary)]">
            <div
              className="h-full rounded-full bg-[var(--color-text-primary)]"
              style={{ width: `${usagePercent}%` }}
            />
          </div>
        </div>
      )}

      {isMobile && hasSupport && (
        <div className="border-t border-[var(--color-border-subtle)] px-3 py-2">
          <div className="flex items-center justify-between">
            <span className="text-[12px] font-medium text-[var(--color-text-tertiary)]">Effort</span>
            <span className="text-[11.5px] text-[var(--color-text-secondary)]">{effortLabel}</span>
          </div>
          <input
            type="range"
            min={0}
            max={Math.max(effortOptions.length - 1, 1)}
            step={1}
            value={effortIndex}
            onChange={(event) => setReasoningLevel(effortOptions[Number(event.target.value)])}
            aria-label="Reasoning effort"
            aria-valuetext={effortLabel}
            className="effort-slider mt-1.5 w-full"
            style={{ '--effort-fill': `${effortPercent}%` } as React.CSSProperties}
          />
        </div>
      )}

      {isMobile && routingVisible && (
        <div className="border-t border-[var(--color-border-subtle)]">
          <button
            type="button"
            onClick={toggleRouting}
            aria-expanded={routingOpen}
            className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left cursor-pointer hover:bg-[var(--color-bg-hover)]/50"
          >
            <span className="flex shrink-0 items-center gap-1.5 text-[12px] font-medium text-[var(--color-text-tertiary)]">
              <Route size={12} strokeWidth={2} className="shrink-0" />
              Provider
            </span>
            <span className="flex min-w-0 items-center gap-1">
              <span
                className={cn(
                  'truncate text-[11.5px]',
                  pinnedTag
                    ? 'text-[var(--color-text-primary)]'
                    : 'text-[var(--color-text-secondary)]'
                )}
              >
                {routingLabel}
              </span>
              <ChevronDown
                size={12}
                className={cn(
                  'shrink-0 text-[var(--color-text-tertiary)] transition-transform duration-150 motion-reduce:transition-none',
                  routingOpen && 'rotate-180'
                )}
              />
            </span>
          </button>

          {routingOpen && (
            <div className="px-2 pb-2">
              <div className="flex items-center justify-between pl-1 pr-0.5 pb-1">
                <span className="text-[10.5px] font-medium text-[var(--color-text-tertiary)]">
                  {endpointStatus === 'ok'
                    ? `${endpoints.length} provider${endpoints.length === 1 ? '' : 's'}`
                    : 'Provider routing'}
                </span>
                <button
                  type="button"
                  onClick={() => void refreshEndpoints(selectedModel, true)}
                  disabled={endpointStatus === 'loading'}
                  aria-label="Refresh providers"
                  title="Refresh providers"
                  className="flex size-5 items-center justify-center rounded-full text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] disabled:opacity-40 cursor-pointer"
                >
                  <RefreshCw
                    size={11}
                    strokeWidth={2.2}
                    className={cn(endpointStatus === 'loading' && 'animate-spin')}
                  />
                </button>
              </div>

              <div className="max-h-[176px] overflow-y-auto overscroll-contain custom-scrollbar">
                <RoutingRow
                  title="Auto"
                  meta="OpenRouter picks the best route"
                  selected={!pinnedTag}
                  onClick={() => setPinnedEndpoint(selectedModel, '')}
                />

                {endpointStatus === 'loading' && endpoints.length === 0 && (
                  <div className="flex items-center justify-center gap-2 px-2 py-4 text-[11.5px] text-[var(--color-text-tertiary)]">
                    <Loader2 size={11} className="animate-spin" />
                    Fetching providers…
                  </div>
                )}

                {endpointStatus === 'error' && (
                  <div className="mx-1 mt-1 flex items-start gap-2 rounded-lg bg-[var(--color-bg-secondary)] px-2 py-2 text-[11px] text-[var(--color-text-tertiary)]">
                    <TriangleAlert size={12} className="mt-px shrink-0" />
                    <div className="min-w-0 flex-1">
                      <p className="leading-snug">
                        {endpointError || 'Could not fetch providers.'}
                      </p>
                      <button
                        type="button"
                        onClick={() => void refreshEndpoints(selectedModel)}
                        className="mt-1 font-medium text-[var(--color-text-primary)] underline underline-offset-2 cursor-pointer"
                      >
                        Try again
                      </button>
                    </div>
                  </div>
                )}

                {endpointStatus === 'ok' && endpoints.length === 0 && (
                  <p className="px-2 py-3 text-center text-[11px] leading-snug text-[var(--color-text-tertiary)]">
                    No separate providers for this model. It uses a fixed route.
                  </p>
                )}

                {endpoints.map((endpoint) => {
                  const available = isOpenRouterEndpointAvailable(endpoint);
                  return (
                    <RoutingRow
                      key={endpoint.tag}
                      title={endpoint.providerName}
                      badge={endpoint.quantization}
                      meta={available ? endpointMetaLine(endpoint) : 'Offline right now'}
                      selected={endpoint.tag === pinnedTag}
                      disabled={!available}
                      titleAttr={endpoint.tag}
                      onClick={() => setPinnedEndpoint(selectedModel, endpoint.tag)}
                    />
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      <CustomProviderDialog
        open={addProviderOpen}
        onClose={() => setAddProviderOpen(false)}
        onAdded={(id) => {
          setAddProviderOpen(false);
          setPane(id as PickerPane);
        }}
      />
    </>
  );

  const hoveredFlyout = !isMobile
    ? createPortal(
        <AnimatePresence>
          {isOpen && hoveredModel && hoveredCaps && (
            <motion.div
              key={`${hoveredModel.model.provider}::${hoveredModel.model.modelId}`}
              ref={flyoutRef}
              data-model-picker-flyout="true"
              onMouseDown={(e) => e.stopPropagation()}
              onMouseEnter={cancelHoverClose}
              onMouseLeave={scheduleHoverClose}
              initial={{ opacity: 0, x: -6, scale: 0.97 }}
              animate={{ opacity: 1, x: 0, scale: 1 }}
              exit={{ opacity: 0, x: -4, scale: 0.97 }}
              transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
              style={{ top: hoveredModel.top, left: hoveredModel.left }}
              className="fixed z-[1250] w-[156px] max-h-[min(420px,calc(100vh-24px))] overflow-y-auto no-scrollbar rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-elevated)] p-1 shadow-xl"
            >
            {hoveredCaps.supportsReasoning && (
              <div>
                <div className="px-2 py-0.5 text-[10.5px] font-medium text-[var(--color-text-tertiary)]">
                  Thinking effort
                </div>
                <div className="space-y-px">
                  {(['auto', ...hoveredCaps.levels.filter((l) => l !== 'auto')] as ReasoningLevel[]).map((level) => {
                    const isCurrentModel =
                      hoveredModel.model.provider === activeProvider &&
                      hoveredModel.model.modelId === selectedModel;
                    const currentEffective: ReasoningLevel =
                      reasoningLevel === 'auto'
                        ? 'auto'
                        : snapReasoningLevel(reasoningLevel, hoveredCaps.levels);
                    const checked = isCurrentModel && currentEffective === level;
                    return (
                      <button
                        key={level}
                        type="button"
                        onClick={() => {
                          selectModel({
                            ...hoveredModel.model,
                            name: modelDisplayName(hoveredModel.model.name, hoveredModel.model.modelId),
                          });
                          setReasoningLevel(level);
                          setHoveredModel(null);
                          setHoveredEndpoint(null);
                          onClose();
                        }}
                        className={cn(
                          'flex w-full items-center justify-between rounded-md px-2 py-1 text-left text-[12px] transition-colors cursor-pointer',
                          checked
                            ? 'bg-[var(--color-bg-hover)] font-medium text-[var(--color-text-primary)]'
                            : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)]/70 hover:text-[var(--color-text-primary)]'
                        )}
                      >
                        <span>{level === 'auto' ? 'Auto' : reasoningLevelLabel(level, hoveredCaps.mode)}</span>
                        {checked && <Check size={12} strokeWidth={2.2} className="shrink-0" />}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className={cn(hoveredCaps.supportsReasoning && 'mt-1 border-t border-[var(--color-border-subtle)] pt-1')}>
              {hoveredModel.model.provider === 'openrouter' ? (
                (() => {
                  const modelId = hoveredModel.model.modelId;
                  const modelEndpoints = endpointsByModel[modelId] ?? [];
                  const modelEndpointStatus = endpointStatusByModel[modelId] ?? 'idle';
                  const modelPinnedTag = pinnedEndpointByModel[modelId] ?? '';
                  const isCurrentModel =
                    hoveredModel.model.provider === activeProvider && modelId === selectedModel;
                  const pinnedEp = modelPinnedTag
                    ? modelEndpoints.find((ep) => ep.tag === modelPinnedTag)
                    : undefined;
                  const currentProviderLabel = modelPinnedTag
                    ? pinnedEp?.providerName || modelPinnedTag
                    : 'Auto';
                  return (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setFlyoutProviderOpen((prev) => {
                            if (prev) setHoveredEndpoint(null);
                            return !prev;
                          });
                        }}
                        aria-expanded={flyoutProviderOpen}
                        className="flex w-full items-center justify-between gap-1.5 rounded-md px-2 py-1 text-left text-[11px] text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)]/70 hover:text-[var(--color-text-primary)] transition-colors cursor-pointer"
                      >
                        <span className="font-medium">Provider</span>
                        <span className="flex min-w-0 items-center gap-1 text-[11px] text-[var(--color-text-secondary)]">
                          <span className="truncate max-w-[68px]">{currentProviderLabel}</span>
                          <ChevronDown
                            size={11}
                            strokeWidth={2}
                            className={cn(
                              'shrink-0 transition-transform duration-150',
                              flyoutProviderOpen && 'rotate-180'
                            )}
                          />
                        </span>
                      </button>
                      <AnimatePresence initial={false}>
                        {flyoutProviderOpen && (
                          <motion.div
                            initial={{ height: 0, opacity: 0 }}
                            animate={{ height: 'auto', opacity: 1 }}
                            exit={{ height: 0, opacity: 0 }}
                            transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
                            className="overflow-hidden"
                          >
                            <div className="mt-0.5 space-y-px">
                              <button
                                type="button"
                                onClick={() => {
                                  selectModel({
                                    ...hoveredModel.model,
                                    name: modelDisplayName(hoveredModel.model.name, modelId),
                                  });
                                  setPinnedEndpoint(modelId, null);
                                }}
                                className={cn(
                                  'flex w-full items-center justify-between rounded-md px-2 py-1 text-left text-[12px] transition-colors cursor-pointer',
                                  isCurrentModel && !modelPinnedTag
                                    ? 'bg-[var(--color-bg-hover)] font-medium text-[var(--color-text-primary)]'
                                    : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)]/70 hover:text-[var(--color-text-primary)]'
                                )}
                              >
                                <span>Auto</span>
                                {isCurrentModel && !modelPinnedTag && <Check size={12} strokeWidth={2.2} className="shrink-0" />}
                              </button>
                              {modelEndpointStatus === 'loading' && modelEndpoints.length === 0 && (
                                <div className="flex items-center gap-1.5 px-2 py-1 text-[11px] text-[var(--color-text-tertiary)]">
                                  <Loader2 size={10} className="animate-spin" />
                                  <span>Loading…</span>
                                </div>
                              )}
                              {modelEndpoints.map((ep) => {
                                const checked = isCurrentModel && modelPinnedTag === ep.tag;
                                const available = isOpenRouterEndpointAvailable(ep);
                                return (
                                  <button
                                    key={ep.tag}
                                    type="button"
                                    disabled={!available}
                                    onMouseEnter={(e) => {
                                      const rect = e.currentTarget.getBoundingClientRect();
                                      const tipW = 168;
                                      const preferredLeft = rect.right + 8;
                                      const left =
                                        preferredLeft + tipW > window.innerWidth - 8
                                          ? Math.max(8, rect.left - tipW - 8)
                                          : preferredLeft;
                                      setHoveredEndpoint({
                                        endpoint: ep,
                                        top: Math.max(8, Math.min(rect.top - 4, window.innerHeight - 96)),
                                        left,
                                      });
                                    }}
                                    onMouseLeave={() => setHoveredEndpoint(null)}
                                    onClick={() => {
                                      selectModel({
                                        ...hoveredModel.model,
                                        name: modelDisplayName(hoveredModel.model.name, modelId),
                                      });
                                      setPinnedEndpoint(modelId, ep.tag);
                                    }}
                                    className={cn(
                                      'flex w-full items-center justify-between gap-1.5 rounded-md px-2 py-1 text-left text-[12px] transition-colors',
                                      available ? 'cursor-pointer' : 'opacity-45 cursor-not-allowed',
                                      checked
                                        ? 'bg-[var(--color-bg-hover)] font-medium text-[var(--color-text-primary)]'
                                        : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)]/70 hover:text-[var(--color-text-primary)]'
                                    )}
                                  >
                                    <span className="min-w-0 flex-1 truncate">{ep.providerName || ep.tag}</span>
                                    {checked && <Check size={12} strokeWidth={2.2} className="shrink-0" />}
                                  </button>
                                );
                              })}
                            </div>
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </>
                  );
                })()
              ) : (
                (() => {
                  const pDef = getProviderDefOrFallback(hoveredModel.model.provider);
                  return (
                    <div className="flex items-center justify-between gap-1.5 rounded-md px-2 py-1 text-[11px] text-[var(--color-text-tertiary)]">
                      <span className="font-medium">Provider</span>
                      <span className="flex min-w-0 items-center gap-1 text-[var(--color-text-secondary)]">
                        <ProviderLogo def={pDef} className="size-3 shrink-0" />
                        <span className="truncate max-w-[78px]">{pDef.shortLabel || pDef.label}</span>
                      </span>
                    </div>
                  );
                })()
              )}
            </div>
            </motion.div>
          )}
        </AnimatePresence>,
        document.body
      )
    : null;

  const endpointPriceTooltip =
    !isMobile && isOpen && hoveredModel && hoveredEndpoint
      ? createPortal(
          <div
            role="tooltip"
            style={{ top: hoveredEndpoint.top, left: hoveredEndpoint.left }}
            className="pointer-events-none fixed z-[1260] w-[168px] rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-elevated)] px-2.5 py-2 text-[11.5px] shadow-xl"
          >
            <div className="flex items-center justify-between gap-2 font-medium text-[var(--color-text-primary)]">
              <span className="truncate">{hoveredEndpoint.endpoint.providerName || hoveredEndpoint.endpoint.tag}</span>
              {hoveredEndpoint.endpoint.quantization && (
                <span className="shrink-0 font-mono text-[10px] text-[var(--color-text-tertiary)]">
                  {hoveredEndpoint.endpoint.quantization}
                </span>
              )}
            </div>
            <div className="mt-1 space-y-0.5 text-[11px] text-[var(--color-text-secondary)] tabular-nums">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[var(--color-text-tertiary)]">Input</span>
                <span>{formatPricePerMillion(hoveredEndpoint.endpoint.pricing.prompt)} / 1M</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[var(--color-text-tertiary)]">Output</span>
                <span>{formatPricePerMillion(hoveredEndpoint.endpoint.pricing.completion)} / 1M</span>
              </div>
              {hoveredEndpoint.endpoint.contextLength ? (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--color-text-tertiary)]">Context</span>
                  <span>{formatContextWindow(hoveredEndpoint.endpoint.contextLength)}</span>
                </div>
              ) : null}
            </div>
          </div>,
          document.body
        )
      : null;

  return (
    <>
      <ModelPickerShell
        isMobile={isMobile}
        exiting={exiting}
        popoverRef={popoverRef}
        onClose={onClose}
        className={className}
        desktopWidthClass="w-[26rem]"
        dialog={null}
      >
        {body}
      </ModelPickerShell>
      {hoveredFlyout}
      {endpointPriceTooltip}
    </>
  );
};
