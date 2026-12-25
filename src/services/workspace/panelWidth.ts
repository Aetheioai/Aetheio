/**
 * Width rules for the resizable workspace panel.
 *
 * The panel was a fixed 370 px column. Dragging its edge needs three decisions
 * that must not live in the component: how narrow/wide it may get, how much room
 * the chat column keeps on a small laptop, and where the width is remembered.
 * These are pure so they can be tested without a DOM.
 */

export const WORKSPACE_PANEL_DEFAULT_WIDTH = 370;
export const WORKSPACE_PANEL_MIN_WIDTH = 280;
export const WORKSPACE_PANEL_MAX_WIDTH = 760;
/** Never let the panel squeeze the chat column below this. */
const WORKSPACE_PANEL_CHAT_RESERVE = 520;
/** One arrow-key press. */
export const WORKSPACE_PANEL_KEYBOARD_STEP = 24;

const STORAGE_KEY = 'aetheio.workspace.panelWidth';

/**
 * Clamps a requested width into `[MIN, MAX]`, and further into whatever the
 * viewport can spare. A viewport narrower than the reserve still yields the
 * minimum, so a resize can never collapse the panel to nothing.
 */
export function clampWorkspacePanelWidth(width: number, viewportWidth?: number): number {
  const fromViewport =
    typeof viewportWidth === 'number' && Number.isFinite(viewportWidth) && viewportWidth > 0
      ? viewportWidth - WORKSPACE_PANEL_CHAT_RESERVE
      : WORKSPACE_PANEL_MAX_WIDTH;
  const max = Math.max(
    WORKSPACE_PANEL_MIN_WIDTH,
    Math.min(WORKSPACE_PANEL_MAX_WIDTH, fromViewport)
  );
  if (typeof width !== 'number' || !Number.isFinite(width)) {
    return Math.min(WORKSPACE_PANEL_DEFAULT_WIDTH, max);
  }
  return Math.min(max, Math.max(WORKSPACE_PANEL_MIN_WIDTH, Math.round(width)));
}

/**
 * Width while dragging the panel's left edge: the edge follows the pointer, so
 * moving left (smaller `currentX`) widens the panel.
 */
export function dragWorkspacePanelWidth(
  startWidth: number,
  startX: number,
  currentX: number,
  viewportWidth?: number
): number {
  return clampWorkspacePanelWidth(startWidth + (startX - currentX), viewportWidth);
}

/** Stored width, or null when nothing valid was saved. */
export function readStoredWorkspacePanelWidth(): number | null {
  try {
    const storage = typeof localStorage === 'undefined' ? null : localStorage;
    if (!storage) return null;
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw || !raw.trim()) return null;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) return null;
    return clampWorkspacePanelWidth(value);
  } catch {
    // Private mode / quota / disabled storage: the panel still works, it just
    // forgets its width between visits.
    return null;
  }
}

export function storeWorkspacePanelWidth(width: number): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(STORAGE_KEY, String(clampWorkspacePanelWidth(width)));
  } catch {}
}
