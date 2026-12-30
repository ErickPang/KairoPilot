import { watch, type FSWatcher } from 'node:fs'

export function watchSkillDirectory(target: string, invalidate: () => void, onError: () => void) {
  let watcher: FSWatcher
  let timer: ReturnType<typeof setTimeout> | undefined
  let closed = false
  const changed = () => {
    if (closed) return
    clearTimeout(timer)
    timer = setTimeout(invalidate, 500)
  }

  try {
    watcher = watch(target, { recursive: true }, changed)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code !== 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' && code !== 'ERR_INVALID_ARG_VALUE') return
    try {
      watcher = watch(target, changed)
    } catch {
      return
    }
  }

  const stop = () => {
    if (closed) return
    closed = true
    clearTimeout(timer)
    watcher.close()
  }
  watcher.on('error', () => {
    if (closed) return
    stop()
    onError()
  })
  return stop
}
