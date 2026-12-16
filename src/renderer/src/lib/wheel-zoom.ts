// Cmd + mouse wheel zooms the app on macOS. Elsewhere Chromium reports Ctrl + wheel to the main
// process ('zoom-changed'), which steps the saved zoom; on macOS it reports nothing, so the
// renderer listens. A trackpad pinch also arrives as Ctrl + wheel, and pinch zoom stays off, so
// only Cmd counts here.

/** Wheel distance that makes one zoom step: one mouse notch, or a short trackpad swipe. */
const STEP_DISTANCE = 100

export function initWheelZoom(): void {
  if (!/Mac/i.test(navigator.platform)) return
  let distance = 0
  window.addEventListener(
    'wheel',
    (event) => {
      if (!event.metaKey || event.ctrlKey) return
      event.preventDefault()
      distance += event.deltaY
      if (Math.abs(distance) < STEP_DISTANCE) return
      const step = distance < 0 ? 1 : -1
      distance = 0
      void window.api.zoom.step(step)
    },
    { passive: false }
  )
}
