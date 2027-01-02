/**
 * A page with a list beside a detail. A narrow window has no room for both, so it shows the detail
 * when one is open and the list when none is. Every such page takes its panes' display
 * from here and its way back from BackToList; the widths side by side stay its own.
 */
export function listDetailPanes(detailOpen: boolean): { list: string; detail: string } {
  return {
    list: detailOpen ? 'hidden md:flex' : 'flex',
    detail: detailOpen ? 'flex' : 'hidden md:flex'
  }
}
