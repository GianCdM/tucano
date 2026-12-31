// The call's join/leave tones: rising when the line opens, falling when it closes, played on the voice's
// echo-cancelled output while the call is up and on a throwaway context once it's over.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { scheduleCue, stateCue } from '../src/renderer/src/realtime/cue'
import { GeminiWebSocketTransport } from '../src/renderer/src/realtime/gemini-ws'

class FakeParam {
  setValueAtTime(): void {}
  linearRampToValueAtTime(): void {}
  exponentialRampToValueAtTime(): void {}
}

class FakeCtx {
  currentTime = 1
  state = 'running'
  destination = { name: 'speakers' }
  freqs: number[] = []
  targets: unknown[] = []
  closed = false
  createOscillator() {
    const ctx = this
    return {
      type: '',
      frequency: { setValueAtTime: (f: number) => void ctx.freqs.push(f) },
      connect: () => {},
      start: () => {},
      stop: () => {}
    }
  }
  createGain() {
    const ctx = this
    return { gain: new FakeParam(), connect: (to: unknown) => void ctx.targets.push(to) }
  }
  close() {
    this.closed = true
    return Promise.resolve()
  }
  resume() {
    return Promise.resolve()
  }
}

describe('call tones', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('rises on join and falls on leave, on the node it is given', () => {
    const ctx = new FakeCtx()
    const dest = { name: 'bus' }
    const end = scheduleCue(ctx as unknown as BaseAudioContext, dest as unknown as AudioNode, 'join')
    expect(ctx.freqs).toHaveLength(2)
    expect(ctx.freqs[1]!).toBeGreaterThan(ctx.freqs[0]!)
    expect(ctx.targets.every((t) => t === dest)).toBe(true)
    expect(end).toBeGreaterThan(ctx.currentTime)
    expect(end - ctx.currentTime).toBeLessThan(0.5) // a short cue, not a jingle

    const leave = new FakeCtx()
    scheduleCue(leave as unknown as BaseAudioContext, dest as unknown as AudioNode, 'leave')
    expect(leave.freqs).toEqual([...ctx.freqs].reverse())
  })

  it('joins when the line first opens and leaves when an opened call ends', () => {
    expect(stateCue('connecting', undefined, false)).toBeNull()
    expect(stateCue('listening', undefined, false)).toBe('join')
    // Back to listening after Eco speaks: not a new join.
    expect(stateCue('listening', undefined, true)).toBeNull()
    expect(stateCue('speaking', undefined, true)).toBeNull()
    expect(stateCue('closed', 'user', true)).toBe('leave')
    expect(stateCue('closed', 'idle', true)).toBe('leave')
    // A call that never opened (a setup error) has nothing to leave; a restart is followed by a new call.
    expect(stateCue('closed', 'error', false)).toBeNull()
    expect(stateCue('closed', 'restart', true)).toBeNull()
  })

  it('plays on the echo-cancelled bus during the call, so the open mic does not send it', () => {
    const made = vi.fn()
    vi.stubGlobal('AudioContext', made)
    const t = new GeminiWebSocketTransport()
    const inner = t as unknown as { closed: boolean; outCtx: FakeCtx; outBus: unknown }
    const ctx = new FakeCtx()
    const bus = { name: 'bus' }
    inner.closed = false
    inner.outCtx = ctx
    inner.outBus = bus
    t.cue('join')
    expect(ctx.freqs).toHaveLength(2)
    expect(ctx.targets.every((x) => x === bus)).toBe(true)
    expect(made).not.toHaveBeenCalled()
  })

  it('after the call, plays on a context of its own and closes it', () => {
    vi.useFakeTimers()
    const made: FakeCtx[] = []
    vi.stubGlobal(
      'AudioContext',
      class extends FakeCtx {
        constructor() {
          super()
          made.push(this)
        }
      }
    )
    const t = new GeminiWebSocketTransport()
    ;(t as unknown as { closed: boolean }).closed = true
    t.cue('leave')
    expect(made).toHaveLength(1)
    expect(made[0]!.freqs[0]!).toBeGreaterThan(made[0]!.freqs[1]!)
    expect(made[0]!.targets.every((x) => x === made[0]!.destination)).toBe(true)
    vi.advanceTimersByTime(1000)
    expect(made[0]!.closed).toBe(true)
  })

  it('without audio output, a tone is skipped instead of breaking the call', () => {
    vi.stubGlobal('AudioContext', () => {
      throw new Error('no audio')
    })
    const t = new GeminiWebSocketTransport()
    ;(t as unknown as { closed: boolean }).closed = true
    expect(() => t.cue('leave')).not.toThrow()
  })
})
