// Percentages are kept separately from the pixel width used by older Morrow releases. That pixel value is a
// fallback for readers that do not understand percentage sizing yet.
export function imageWidthPercent(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 && value <= 100
    ? Math.round(value)
    : null;
}
