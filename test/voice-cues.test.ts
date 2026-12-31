// The call's join/leave tones: rising when the line opens, falling when it closes, played on the voice's
// echo-cancelled output, which outlives the call just long enough for the end tone.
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

  // The end tone used to go to a fresh AudioContext made as the call shut down, closed 310 ms later by the
  // wall clock: a context that took longer to start (iOS, while it tears the mic down) was closed silent.
  function liveCall(): { t: GeminiWebSocketTransport; ctx: FakeCtx; bus: unknown; loop: { closed: boolean }; mic: { stopped: boolean }; ws: { closed: boolean } } {
    const t = new GeminiWebSocketTransport()
    const ctx = new FakeCtx()
    const bus = { name: 'bus' }
    const loop = { closed: false }
    const mic = { stopped: false }
    const ws = { closed: false }
    Object.assign(t as object, {
      closed: false,
      outCtx: ctx,
      outBus: bus,
      loopback: { close: () => void (loop.closed = true) },
      stream: { getTracks: () => [{ stop: () => void (mic.stopped = true) }] },
      ws: { readyState: WebSocket.OPEN, send: () => {}, close: () => void (ws.closed = true) }
    })
    return { t, ctx, bus, loop, mic, ws }
  }

  for (const reason of ['user', 'idle', 'error']) {
    it(`a call ending (${reason}) plays the end tone on its own running output, then lets it go`, () => {
      vi.useFakeTimers()
      const made = vi.fn()
      vi.stubGlobal('AudioContext', made)
      const { t, ctx, bus, loop, mic, ws } = liveCall()
      // As the hook does: the 'closed' event asks for the tone, in the same tick.
      Object.assign(t as object, {
        onEvent: (e: { type: string; state?: string }) => {
          if (e.type === 'state' && e.state === 'closed') t.cue('leave')
        }
      })
      t.disconnect(reason)
      // The mic and the connection stop right away: the tone doesn't hold the call open.
      expect(mic.stopped).toBe(true)
      expect(ws.closed).toBe(true)
      expect(made).not.toHaveBeenCalled()
      expect(ctx.freqs[0]!).toBeGreaterThan(ctx.freqs[1]!)
      expect(ctx.targets.every((x) => x === bus)).toBe(true)
      // The output stays up until the tone is over, then closes.
      expect(ctx.closed).toBe(false)
      expect(loop.closed).toBe(false)
      vi.advanceTimersByTime(1000)
      expect(ctx.closed).toBe(true)
      expect(loop.closed).toBe(true)
    })
  }

  it('with no tone asked for (Sounds off), the output closes on the next tick', () => {
    vi.useFakeTimers()
    const { t, ctx, loop } = liveCall()
    t.disconnect('user')
    vi.advanceTimersByTime(0)
    expect(ctx.closed).toBe(true)
    expect(loop.closed).toBe(true)
  })

  it('once the output is gone, a tone is skipped instead of breaking anything', () => {
    const made = vi.fn()
    vi.stubGlobal('AudioContext', made)
    const t = new GeminiWebSocketTransport()
    ;(t as unknown as { closed: boolean }).closed = true
    expect(() => t.cue('leave')).not.toThrow()
    expect(made).not.toHaveBeenCalled()
  })
})
