import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { watchSkillDirectory } from './watchSkillDirectory'

const watch = vi.hoisted(() => vi.fn())
vi.mock('node:fs', () => ({ watch }))
afterEach(() => { vi.useRealTimers(); watch.mockReset() })

it.each(['dispose', 'error'])('coalesces skill changes and cancels pending work on %s', reason => {
  vi.useFakeTimers()
  const watcher = Object.assign(new EventEmitter(), { close: vi.fn() })
  watch.mockImplementationOnce(() => { throw Object.assign(new Error(), { code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' }) })
    .mockReturnValue(watcher)
  const invalidate = vi.fn()
  const failed = vi.fn()
  const stop = watchSkillDirectory('skills', invalidate, failed)
  const change = watch.mock.calls[1][1]
  change()
  vi.advanceTimersByTime(400)
  change()
  vi.advanceTimersByTime(499)
  expect(invalidate).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(invalidate).toHaveBeenCalledTimes(1)
  change()
  if (reason === 'error') watcher.emit('error', new Error('unavailable'))
  else stop?.()
  change()
  vi.runAllTimers()
  expect(invalidate).toHaveBeenCalledTimes(1)
  expect(watcher.close).toHaveBeenCalledTimes(1)
  expect(failed).toHaveBeenCalledTimes(reason === 'error' ? 1 : 0)
})
