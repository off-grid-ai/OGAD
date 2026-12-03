/**
 * How many columns a grid of guide pictures gets. Ported from the phone app's GuideTiles, so the
 * desktop's tiles fill their space the same way: the column count whose tiles come closest to a
 * picture's shape. A tall narrow column stacks the pictures; a wide short band lays them side by
 * side. Either way the pictures fill their tiles instead of sitting in empty bands.
 */

/** A desktop screen with its caption is wider than tall; tiles aim for this width : height. */
export const DESKTOP_TILE_SHAPE = 1.25

/** Before the space is measured: up to three in one row, four as two by two, then three or four. */
export const columnsFor = (count: number): number => {
  if (count <= 3) return Math.max(count, 1)
  if (count === 4) return 2
  return count <= 6 ? 3 : 4
}

/** Once the space is measured: the column count whose tiles are closest to `shape`. */
export function columnsForSpace(
  count: number,
  width: number,
  height: number,
  shape = DESKTOP_TILE_SHAPE
): number {
  if (count <= 1 || width <= 0 || height <= 0) return columnsFor(count)
  let best = 1
  let bestMiss = Infinity
  for (let columns = 1; columns <= count; columns++) {
    const rows = Math.ceil(count / columns)
    // A last row more than half empty leaves a stretched tile or a hole: never that.
    if ((rows * columns - count) * 2 >= columns && columns > 1) continue
    const miss = Math.abs(Math.log(width / columns / (height / rows) / shape))
    if (miss < bestMiss) {
      best = columns
      bestMiss = miss
    }
  }
  return best
}

/** Splits items into rows of `size`. */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  const rows: T[][] = []
  for (let i = 0; i < items.length; i += size) rows.push(items.slice(i, i + size))
  return rows
}
