import { describe, expect, it, vi } from 'vitest'
import { GeminiWebSocketTransport } from '../src/renderer/src/realtime/gemini-ws'
import { smoothVoiceLevel } from '../src/renderer/src/realtime/level'
import type { RealtimeEvent } from '../src/renderer/src/realtime/transport'

describe('voice veil levels', () => {
  it('raises the level quickly and lets a pause settle more slowly', () => {
    const high = smoothVoiceLevel(0, 0.8, 100)
    expect(high).toBeGreaterThan(0.6)
    const paused = smoothVoiceLevel(high, 0, 100)
    expect(paused).toBeGreaterThan(high * 0.65)
    expect(smoothVoiceLevel(paused, 0, 1500)).toBeLessThan(0.01)
  })

  it('samples Gemini playback independently of the microphone, even when the mic is muted', () => {
    const transport = new GeminiWebSocketTransport() as unknown as {
      onEvent: (event: RealtimeEvent) => void
      inputLevel: number
      outMeter: Pick<AnalyserNode, 'fftSize' | 'getFloatTimeDomainData'>
      activeSources: Set<unknown>
      setMuted(value: boolean): void
      emitLevels(): void
    }
    const heard = vi.fn()
    transport.onEvent = heard
    transport.inputLevel = 0.3
    transport.activeSources.add({})
    let pcm = 0.05
    transport.outMeter = { fftSize: 16, getFloatTimeDomainData: (buffer) => buffer.fill(pcm) }
    transport.emitLevels()
    expect(heard).toHaveBeenLastCalledWith({ type: 'level', input: 0.3, output: expect.closeTo(0.25) })
    pcm = 0.16
    transport.setMuted(true)
    expect(heard).toHaveBeenLastCalledWith({ type: 'level', input: 0, output: expect.closeTo(0.8) })
  })
})
