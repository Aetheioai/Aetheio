import { logger } from './logger';

interface LatencyReport {
  uiTransitions: { count: number; avgMs: number; p50Ms: number; p95Ms: number; maxMs: number };
  apiCalls: { count: number; avgMs: number; p50Ms: number; p95Ms: number; maxMs: number; cacheHitRate: string };
  usageChecks: { count: number; avgMs: number; p50Ms: number; p95Ms: number; maxMs: number; cacheHitRate: string };
  ttft: { count: number; avgMs: number; p50Ms: number; p95Ms: number; maxMs: number };
}

interface MetricsSnapshot {
  cacheHits: number;
  cacheMisses: number;
  promptTokens: number;
  cachedTokens: number;
  compactionTriggers: number;
  uiTransitions: number[];
  apiCalls: number[];
  apiCacheHits: number;
  apiCacheMisses: number;
  usageChecks: number[];
  usageCacheHits: number;
  usageCacheMisses: number;
}

const MAX_METRIC_SAMPLES = 500;

class MetricsCollector {
  private pushSample(buffer: number[], value: number): void {
    buffer.push(value);
    if (buffer.length > MAX_METRIC_SAMPLES) buffer.shift();
  }
  private cacheHits = 0;
  private cacheMisses = 0;
  private promptTokens = 0;
  private cachedTokens = 0;
  private compactionTriggers = 0;

  private uiTransitions: number[] = [];
  private apiCalls: number[] = [];
  private apiCacheHits = 0;
  private apiCacheMisses = 0;
  private usageChecks: number[] = [];
  private usageCacheHits = 0;
  private usageCacheMisses = 0;

  private logInterval: ReturnType<typeof setInterval> | null = null;

  recordCacheHit(): void {
    this.cacheHits++;
  }

  recordCacheMiss(): void {
    this.cacheMisses++;
  }

  recordPromptCacheUsage(promptTokens: number, cachedTokens: number): void {
    const safePrompt = Number.isFinite(promptTokens) && promptTokens > 0 ? promptTokens : 0;
    const safeCached =
      Number.isFinite(cachedTokens) && cachedTokens > 0 ? Math.min(cachedTokens, safePrompt) : 0;
    this.promptTokens += safePrompt;
    this.cachedTokens += safeCached;
  }

  recordCompactionTrigger(): void {
    this.compactionTriggers++;
  }

  startUiTransition(_name?: string): number {
    return performance.now();
  }

  endUiTransition(name: string, startTime: number): number {
    const duration = performance.now() - startTime;
    this.pushSample(this.uiTransitions, duration);
    logger.info(`UI Transition [${name}] took ${Math.round(duration)}ms`, {
      operation: 'ui_transition',
      name,
      durationMs: Math.round(duration),
    });
    return duration;
  }

  recordApiCall(endpointOrOp: string, durationMs: number, cacheHit = false): void {
    this.pushSample(this.apiCalls, durationMs);
    if (cacheHit) {
      this.apiCacheHits++;
    } else {
      this.apiCacheMisses++;
    }
    logger.info(`API Call [${endpointOrOp}] took ${Math.round(durationMs)}ms (cacheHit=${cacheHit})`, {
      operation: 'api_call',
      endpoint: endpointOrOp,
      durationMs: Math.round(durationMs),
      cacheHit,
    });
  }

  recordUsageCheck(durationMs: number, cacheHit = false): void {
    this.pushSample(this.usageChecks, durationMs);
    if (cacheHit) {
      this.usageCacheHits++;
    } else {
      this.usageCacheMisses++;
    }
    logger.info(`Usage check took ${durationMs.toFixed(2)}ms (cacheHit=${cacheHit})`, {
      operation: 'usage_check',
      durationMs: Number(durationMs.toFixed(2)),
      cacheHit,
    });
  }

  private ttftRecords: number[] = [];

  recordTtft(durationMs: number): void {
    this.pushSample(this.ttftRecords, durationMs);
    logger.info(`Prompt-to-First-Token (TTFT) took ${Math.round(durationMs)}ms`, {
      operation: 'ttft_latency',
      durationMs: Math.round(durationMs),
    });
  }

  private calcPercentile(sorted: number[], p: number): number {
    if (sorted.length === 0) return 0;
    const index = Math.ceil((p / 100) * sorted.length) - 1;
    return Math.round(sorted[Math.max(0, Math.min(index, sorted.length - 1))]);
  }

  private calcStats(arr: number[], hits = 0, misses = 0) {
    if (arr.length === 0) {
      return { count: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, cacheHitRate: '0%' };
    }
    const sorted = [...arr].sort((a, b) => a - b);
    const sum = sorted.reduce((a, b) => a + b, 0);
    const totalCache = hits + misses;
    const cacheHitRate = totalCache > 0 ? `${Math.round((hits / totalCache) * 100)}%` : '0%';

    return {
      count: sorted.length,
      avgMs: Math.round(sum / sorted.length),
      p50Ms: this.calcPercentile(sorted, 50),
      p95Ms: this.calcPercentile(sorted, 95),
      maxMs: Math.round(sorted[sorted.length - 1]),
      cacheHitRate,
    };
  }

  getLatencyReport(): LatencyReport {
    return {
      uiTransitions: this.calcStats(this.uiTransitions),
      apiCalls: this.calcStats(this.apiCalls, this.apiCacheHits, this.apiCacheMisses),
      usageChecks: this.calcStats(this.usageChecks, this.usageCacheHits, this.usageCacheMisses),
      ttft: this.calcStats(this.ttftRecords),
    };
  }

  getCacheHitRate(): number {
    if (this.promptTokens > 0) {
      return this.cachedTokens / this.promptTokens;
    }
    const total = this.cacheHits + this.cacheMisses;
    return total === 0 ? 0 : this.cacheHits / total;
  }

  snapshot(): MetricsSnapshot {
    return {
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      promptTokens: this.promptTokens,
      cachedTokens: this.cachedTokens,
      compactionTriggers: this.compactionTriggers,
      uiTransitions: [...this.uiTransitions],
      apiCalls: [...this.apiCalls],
      apiCacheHits: this.apiCacheHits,
      apiCacheMisses: this.apiCacheMisses,
      usageChecks: [...this.usageChecks],
      usageCacheHits: this.usageCacheHits,
      usageCacheMisses: this.usageCacheMisses,
    };
  }

  logPeriodicSummary(): void {
    const report = this.getLatencyReport();
    logger.info('Metrics summary', {
      operation: 'metrics',
      compactionTriggers: this.compactionTriggers,
      cacheHitRate: `${Math.round(this.getCacheHitRate() * 100)}%`,
      uiTransitions: report.uiTransitions,
      apiCalls: report.apiCalls,
      usageChecks: report.usageChecks,
    });
  }

  startPeriodicLogging(intervalMs = 300000): void {
    this.stopPeriodicLogging();
    this.logInterval = setInterval(() => this.logPeriodicSummary(), intervalMs);
  }

  stopPeriodicLogging(): void {
    if (this.logInterval) {
      clearInterval(this.logInterval);
      this.logInterval = null;
    }
  }

  reset(): void {
    this.cacheHits = 0;
    this.cacheMisses = 0;
    this.promptTokens = 0;
    this.cachedTokens = 0;
    this.compactionTriggers = 0;
    this.uiTransitions = [];
    this.apiCalls = [];
    this.apiCacheHits = 0;
    this.apiCacheMisses = 0;
    this.usageChecks = [];
    this.usageCacheHits = 0;
    this.usageCacheMisses = 0;
    this.ttftRecords = [];
  }
}

export const metricsCollector = new MetricsCollector();
