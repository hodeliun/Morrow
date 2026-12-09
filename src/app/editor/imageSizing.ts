import { imageWidthPercent } from '../../core/imageSizing';

export type ImageResizeSide = 'left' | 'right';

export function clampImagePercent(value: number): number {
  return Math.round(Math.min(100, Math.max(1, Number.isFinite(value) ? value : 100)));
}

export function imagePercentForWidth(width: number, availableWidth: number): number {
  if (!Number.isFinite(width) || !Number.isFinite(availableWidth) || width <= 0 || availableWidth <= 0)
    return 100;
  return clampImagePercent((width / availableWidth) * 100);
}

export function imagePercentForKeyboard(current: number, key: string, shift: boolean): number | null {
  if (key === 'Home') return 1;
  if (key === 'End') return 100;
  const step = shift ? 10 : 1;
  if (key === 'ArrowLeft' || key === 'ArrowDown') return clampImagePercent(current - step);
  if (key === 'ArrowRight' || key === 'ArrowUp') return clampImagePercent(current + step);
  return null;
}

export function imagePercentForDrag(
  current: number,
  side: ImageResizeSide,
  deltaX: number,
  availableWidth: number,
  centered: boolean,
): number {
  if (!Number.isFinite(availableWidth) || availableWidth <= 0) return clampImagePercent(current);
  const direction = side === 'right' ? 1 : -1;
  const anchor = centered ? 2 : 1;
  return clampImagePercent(current + ((deltaX * direction * anchor) / availableWidth) * 100);
}

export function parseImageWidthPercent(styleWidth: string | null | undefined): number | null {
  const match = /^\s*(\d+(?:\.\d+)?)%\s*$/.exec(styleWidth ?? '');
  return match ? imageWidthPercent(Number(match[1])) : null;
}
