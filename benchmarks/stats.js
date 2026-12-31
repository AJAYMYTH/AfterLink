export function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const avg = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
  const percentile = (fraction) => sorted[Math.floor(sorted.length * fraction)];
  return { avg, p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99), min: sorted[0], max: sorted.at(-1) };
}
