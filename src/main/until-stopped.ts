/** What `work` gives, or undefined as soon as the person presses Stop. The work itself may go on; its late result or
 *  failure is dropped. */
export async function untilStopped<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined
): Promise<T | undefined> {
  if (!signal) return work
  work.catch(() => {})
  if (signal.aborted) return undefined
  let stop: (() => void) | undefined
  const stopped = new Promise<undefined>((resolve) => {
    stop = () => resolve(undefined)
    signal.addEventListener('abort', stop, { once: true })
  })
  return Promise.race([work, stopped]).finally(
    () => stop && signal.removeEventListener('abort', stop)
  )
}
