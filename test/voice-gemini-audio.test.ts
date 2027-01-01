import { afterEach, expect, it, vi } from 'vitest'
import type { RealtimeSessionGrant } from '../src/shared/realtime'
import { GeminiWebSocketTransport } from '../src/renderer/src/realtime/gemini-ws'
import { routeThroughWebRtc, type AecLoopback } from '../src/renderer/src/realtime/aec-loopback'

vi.mock('../src/renderer/src/realtime/aec-loopback', () => ({ routeThroughWebRtc: vi.fn() }))

const grant: RealtimeSessionGrant = {
  transport: 'websocket',
  provider: 'gemini',
  url: 'wss://example.invalid',
  token: 'fake',
  model: 'gemini-live-1',
  voice: '',
  expiresAt: 0,
  idleTimeoutSec: 60,
  conversationId: 'c1',
  systemPrompt: '',
  recentTurns: [],
  tools: [],
  compressionTokens: 1024
}

class FakeSocket {
  static OPEN = 1
  static instance: FakeSocket
  readyState = FakeSocket.OPEN
  send = vi.fn<(data: string) => void>()
  close = vi.fn()
  onmessage?: (event: { data: string }) => Promise<void>

  constructor() { FakeSocket.instance = this }
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = []
  options?: AudioContextOptions
  sampleRate: number
  currentTime = 0
  state = 'running'
  destination = {}
  processor = { connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: (_event: { inputBuffer: { getChannelData: () => Float32Array } }) => {} }
  createGain = vi.fn(() => ({ connect: vi.fn() }))
  createAnalyser = vi.fn(() => ({ fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(0) }))
  createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
  createScriptProcessor = vi.fn(() => this.processor)
  createBuffer = vi.fn((_channels: number, length: number, rate: number) => ({
    duration: length / rate,
    getChannelData: () => new Float32Array(length)
  }))
  createBufferSource = vi.fn(() => ({ connect: vi.fn(), start: vi.fn(), stop: vi.fn() }))
  close = vi.fn(async () => {})

  constructor(options?: AudioContextOptions) {
    this.options = options
    this.sampleRate = options?.sampleRate ?? 44_100
    FakeAudioContext.instances.push(this)
  }
}

afterEach(() => {
  FakeAudioContext.instances = []
  vi.unstubAllGlobals()
  vi.useRealTimers()
  vi.mocked(routeThroughWebRtc).mockReset()
})

it('waits for the local playback route and uses native contexts while keeping the Gemini PCM rates', async () => {
  vi.useFakeTimers()
  const mic = { getTracks: () => [{ stop: vi.fn() }] }
  const getUserMedia = vi.fn(async () => mic)
  let finishPlayback!: (loop: AecLoopback) => void
  vi.mocked(routeThroughWebRtc).mockReturnValue(new Promise((resolve) => {
    finishPlayback = resolve
  }))
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
  vi.stubGlobal('AudioContext', FakeAudioContext)
  vi.stubGlobal('WebSocket', FakeSocket)
  const t = new GeminiWebSocketTransport()
  const events = vi.fn()
  const connected = t.connect(grant, events)

  try {
    await Promise.resolve()
    const ws = FakeSocket.instance
    const setup = ws.onmessage!({ data: JSON.stringify({ setupComplete: {} }) })
    expect(events).not.toHaveBeenCalledWith({ type: 'state', state: 'listening' })
    expect(FakeAudioContext.instances).toHaveLength(1)

    const loop = { close: vi.fn() }
    finishPlayback(loop)
    await setup
    await connected
    expect(getUserMedia).toHaveBeenCalledWith({ audio: expect.objectContaining({ echoCancellation: true }) })
    const [output, input] = FakeAudioContext.instances
    expect([output!.options, input!.options]).toEqual([undefined, undefined])
    expect([output!.sampleRate, input!.sampleRate]).toEqual([44_100, 44_100])

    // A 16 kHz frame straddles these two native chunks. The split must not lose a sample.
    for (const size of [200, 241]) {
      const frame = new Float32Array(size).fill(0.5)
      input!.processor.onaudioprocess({ inputBuffer: { getChannelData: () => frame } })
    }
    const frames = ws.send.mock.calls.map(([json]) => JSON.parse(json).realtimeInput.audio)
    expect(frames.map((frame) => frame.mimeType)).toEqual(['audio/pcm;rate=16000', 'audio/pcm;rate=16000'])
    const pcm = Buffer.concat(frames.map((frame) => Buffer.from(frame.data, 'base64')))
    expect(pcm.length / 2).toBe(160)
    expect(Array.from({ length: 160 }, (_, i) => pcm.readInt16LE(i * 2))).toEqual(Array(160).fill(16_383))

    await ws.onmessage!({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [
      { inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAA=' } }
    ] } } }) })
    expect(output!.createBuffer).toHaveBeenCalledWith(1, 1, 24_000)
    expect(events).toHaveBeenCalledWith({ type: 'state', state: 'speaking' })
    input!.processor.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(441).fill(0.3) } })
    expect(ws.send).toHaveBeenCalledTimes(3)
    await ws.onmessage!({ data: JSON.stringify({ serverContent: { interrupted: true } }) })
    expect(output!.createBufferSource.mock.results[0]!.value.stop).toHaveBeenCalledOnce()
    expect(events).toHaveBeenCalledWith({ type: 'interrupted' })
    t.disconnect()
    vi.runAllTimers()
    expect(loop.close).toHaveBeenCalledOnce()
  } finally {
    finishPlayback({ close: vi.fn() })
    t.disconnect()
    await vi.runAllTimersAsync()
  }
})
