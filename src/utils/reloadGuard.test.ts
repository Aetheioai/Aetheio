import { describe, it, expect, beforeEach } from 'vitest';
import {
  requestAutoReload,
  resetReloadGuard,
  MAX_AUTO_RELOADS,
} from './reloadGuard';

// Node test environment: minimal in-memory sessionStorage stub.
const store = new Map<string, string>();
if (typeof (globalThis as any).sessionStorage === 'undefined') {
  (globalThis as any).sessionStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
    clear: () => void store.clear(),
  };
}
const sessionStorageRef = (globalThis as any).sessionStorage as Storage;

describe('requestAutoReload', () => {
  beforeEach(() => {
    sessionStorageRef.clear();
    resetReloadGuard();
  });

  it('allows up to MAX_AUTO_RELOADS attempts, then refuses', () => {
    for (let i = 0; i < MAX_AUTO_RELOADS; i++) {
      expect(requestAutoReload()).toBe(true);
    }
    // Budget exhausted — the caller must surface the error instead of looping.
    expect(requestAutoReload()).toBe(false);
    expect(requestAutoReload()).toBe(false);
  });

  it('resets the budget after the window expires', () => {
    for (let i = 0; i < MAX_AUTO_RELOADS; i++) requestAutoReload();
    expect(requestAutoReload()).toBe(false);

    // Simulate the 30s window elapsing between reloads.
    const raw = sessionStorageRef.getItem('aetheio:reload-guard');
    const state = JSON.parse(raw!);
    sessionStorageRef.setItem(
      'aetheio:reload-guard',
      JSON.stringify({ ...state, startedAt: state.startedAt - 60_000 })
    );
    expect(requestAutoReload()).toBe(true);
  });

  it('returns false when sessionStorage throws', () => {
    const origGet = sessionStorageRef.getItem;
    sessionStorageRef.getItem = () => {
      throw new Error('SecurityError');
    };
    try {
      expect(requestAutoReload()).toBe(false);
    } finally {
      sessionStorageRef.getItem = origGet;
    }
  });
});
