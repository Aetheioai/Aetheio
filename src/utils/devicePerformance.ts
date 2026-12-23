type DeviceTier = 'high' | 'mid' | 'low';

let cachedTier: DeviceTier | null = null;
let cachedOverride: DeviceTier | null | undefined = undefined;

/**
 * Runtime downgrade written by the FPS governor (see fpsGovernor.ts) when a
 * device that was classified too optimistically measures a sustained frame
 * rate below the 45fps floor. Persisted so the device stays on the safe tier
 * across reloads instead of re-janking on every session.
 */
const OVERRIDE_KEY = 'aetheio_perf_tier_override';

/**
 * CPU micro-benchmark score (millions of mixed ops/sec), computed once at boot
 * by the inline script in index.html and cached in localStorage for 7 days.
 * KEEP THE KEY, TTL AND THRESHOLDS IN SYNC WITH index.html — both must agree
 * or the pre-paint CSS class and the runtime tier will diverge.
 */
const BENCH_KEY = 'aetheio_bench_v1';
const BENCH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const BENCH_LOW = 50;
const BENCH_MID = 150;

function readOverride(): DeviceTier | null {
    if (cachedOverride !== undefined) return cachedOverride;
    try {
        const v = localStorage.getItem(OVERRIDE_KEY);
        cachedOverride = v === 'low' || v === 'mid' ? v : null;
    } catch {
        cachedOverride = null;
    }
    return cachedOverride;
}

function loadBenchmarkScore(): number | null {
    try {
        const raw = localStorage.getItem(BENCH_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as { s?: number; ts?: number };
        if (typeof parsed?.s !== 'number' || typeof parsed?.ts !== 'number') return null;
        if (Date.now() - parsed.ts > BENCH_TTL_MS) return null;
        return parsed.s;
    } catch {
        return null;
    }
}

export function getDeviceTier(): DeviceTier {
    const override = readOverride();
    if (override) {
        cachedTier = override;
        return cachedTier;
    }
    if (cachedTier) return cachedTier;
    if (typeof window === 'undefined' || typeof navigator === 'undefined') {
        cachedTier = 'mid';
        return cachedTier;
    }

    const nav = navigator as any;
    const cores = nav.hardwareConcurrency ?? 8;
    const memory = nav.deviceMemory ?? 4;

    // Hard low signals: tiny core counts / RAM. These never get the full
    // experience regardless of benchmark. OS reduce-motion is NOT a tier
    // signal — it is handled by the motion mode (see resolveMotionEnabled).
    if (cores <= 2 || memory <= 2) {
        cachedTier = 'low';
        return cachedTier;
    }

    const bench = loadBenchmarkScore();

    // Benchmark score separates high/mid/low cores better than advertised core/RAM counts.
    if (bench !== null) {
        cachedTier = bench < BENCH_LOW ? 'low' : bench < BENCH_MID ? 'mid' : 'high';
    } else {
        // No benchmark (private mode / storage blocked): fall back to specs,
        // but err on the safe side — spec-ambiguous devices get 'mid'.
        cachedTier = cores <= 6 || memory <= 4 ? 'mid' : 'high';
    }
    return cachedTier;
}

export function isLowEndDevice(): boolean {
    return getDeviceTier() === 'low';
}


/** Downgrade the tier at runtime. Applies the matching pre-paint CSS class immediately. */
export function forceTierDowngrade(tier: 'low' | 'mid', reason?: string): void {
    try { localStorage.setItem(OVERRIDE_KEY, tier); } catch { /* storage blocked */ }
    cachedOverride = tier;
    cachedTier = tier;
    const root = document.documentElement;
    root.classList.toggle('dev-tier-low', tier === 'low');
    root.classList.toggle('dev-tier-mid', tier === 'mid');
    root.dataset.deviceTier = tier;
    try {
        window.dispatchEvent(new CustomEvent('aetheio-tier-changed', { detail: { tier, reason } }));
    } catch { /* non-fatal */ }
}

/** Multiplier applied to streaming render throttles. Lower-end devices get
 *  wider batching windows so ReactMarkdown is re-parsed far less often. */
export function getStreamThrottleFactor(): number {
    const tier = getDeviceTier();
    if (tier === 'low') return 2.4;
    if (tier === 'mid') return 1.8;
    return 1;
}
