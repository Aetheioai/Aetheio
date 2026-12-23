/**
 * Measures rendered FPS during active chat streaming and persists a tier
 * downgrade if sustained frame rate drops below 45fps.
 */

import { forceTierDowngrade, getDeviceTier } from './devicePerformance';

const SAMPLE_WINDOW_MS = 1500;
const MIN_STREAM_MS = 400;
const FPS_FLOOR = 45;
const BAD_WINDOWS_REQUIRED = 2;
const BOOT_GRACE_MS = 2000;
const DOWNGRADE_COOLDOWN_MS = 60_000;

const bootTime = Date.now();
let badWindows = 0;
let rafId = 0;
let windowStart = 0;
let frameCount = 0;
let sampling = false;
let lastDowngradeAt = 0;

function stopSampling() {
    if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
    }
    sampling = false;
}

function finishWindow() {
    const duration = performance.now() - windowStart;
    stopSampling();
    if (duration < MIN_STREAM_MS || frameCount < 10) {
        badWindows = 0;
        return;
    }
    const fps = (frameCount / duration) * 1000;

    if (fps < FPS_FLOOR) {
        badWindows++;
        if (badWindows >= BAD_WINDOWS_REQUIRED && Date.now() - lastDowngradeAt >= DOWNGRADE_COOLDOWN_MS) {
            const current = getDeviceTier();
            if (current === 'high') {
                forceTierDowngrade('mid', `sustained ${Math.round(fps)}fps < ${FPS_FLOOR}fps floor`);
            } else if (current === 'mid') {
                forceTierDowngrade('low', `sustained ${Math.round(fps)}fps < ${FPS_FLOOR}fps floor`);
            }
            lastDowngradeAt = Date.now();
            badWindows = 0;
            return;
        }
    } else {
        badWindows = 0;
    }
}

export function noteStreamingStarted(): void {
    if (sampling) return;
    if (Date.now() - lastDowngradeAt < DOWNGRADE_COOLDOWN_MS) return;
    if (document.visibilityState !== 'visible') return;
    if (Date.now() - bootTime < BOOT_GRACE_MS) return;
    if (getDeviceTier() === 'low') return;

    sampling = true;
    windowStart = performance.now();
    frameCount = 0;

    const step = () => {
        if (!sampling) return;
        frameCount++;
        if (performance.now() - windowStart >= SAMPLE_WINDOW_MS) {
            finishWindow();
            return;
        }
        rafId = requestAnimationFrame(step);
    };
    rafId = requestAnimationFrame(step);
}

/** Stop an in-flight window early (stream aborted, tab hidden). No evaluation. */
export function noteStreamingEnded(): void {
    if (sampling) stopSampling();
    badWindows = 0;
}

if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') {
            stopSampling();
            badWindows = 0;
        }
    });
}

