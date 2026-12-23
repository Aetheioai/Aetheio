export function formatPricePerMillion(perToken: number | undefined): string {
  if (perToken === undefined || !Number.isFinite(perToken) || perToken < 0) return '—';
  const perMillion = perToken * 1_000_000;
  if (perMillion === 0) return 'Free';
  if (perMillion < 0.0001) return '<$0.0001';
  const fixed =
    perMillion >= 1 ? perMillion.toFixed(2) : perMillion >= 0.1 ? perMillion.toFixed(3) : perMillion.toFixed(4);
  return `$${fixed.replace(/\.?0+$/, '')}`;
}

export function formatContextWindow(tokens: number | undefined): string {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return '';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  return `${Math.round(tokens / 1000)}k`;
}
