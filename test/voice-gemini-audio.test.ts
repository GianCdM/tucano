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
  onopen?: () => void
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
  playbackRms = 0
  createAnalyser = vi.fn(() => ({ fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(this.playbackRms) }))
  createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
  createScriptProcessor = vi.fn(() => this.processor)
  createBuffer = vi.fn((_channels: number, length: number, rate: number) => ({
    duration: length / rate,
    getChannelData: () => new Float32Array(length)
  }))
  createBufferSource = vi.fn(() => ({ connect: vi.fn(), start: vi.fn(), stop: vi.fn(), onended: null as (() => void) | null }))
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

it('keeps a long count active across a network gap, turn completion and idle expiry', async () => {
  vi.useFakeTimers()
  vi.mocked(routeThroughWebRtc).mockResolvedValue({ close: vi.fn() })
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } })
  vi.stubGlobal('AudioContext', FakeAudioContext)
  vi.stubGlobal('WebSocket', FakeSocket)
  const t = new GeminiWebSocketTransport()
  const events = vi.fn()
  const connected = t.connect({ ...grant, idleTimeoutSec: 1 }, events)
  await Promise.resolve()
  const send = (message: unknown) => FakeSocket.instance.onmessage!({ data: JSON.stringify(message) })
  const content = (value: unknown) => send({ serverContent: value })
  const states = () => events.mock.calls.map(([event]) => event).filter((event) => event.type === 'state').map((event) => event.state)
  const chunk = { modelTurn: { parts: [{ inlineData: {
    mimeType: 'audio/pcm;rate=24000', data: Buffer.alloc(24_000 * 2 * 2).toString('base64')
  } }] } }

  try {
    await send({ setupComplete: {} })
    await connected
    const output = FakeAudioContext.instances[0]!
    await content(chunk)
    const first = output.createBufferSource.mock.results[0]!.value
    output.currentTime = 2.02
    first.onended!()
    expect(states().at(-1)).toBe('speaking')

    await content(chunk)
    await content(chunk)
    await content({ outputTranscription: { text: '1, 2, 3, … 20.', finished: true }, turnComplete: true })
    const [, middle, tail] = output.createBufferSource.mock.results.map((result) => result.value)
    expect(events).toHaveBeenCalledWith({ type: 'transcript', role: 'assistant', text: '1, 2, 3, … 20.', final: true })
    vi.advanceTimersByTime(4_000)
    expect(states().at(-1)).toBe('speaking')
    expect(tail!.stop).not.toHaveBeenCalled()
    middle!.onended!()
    expect(states().at(-1)).toBe('speaking')
    tail!.onended!()
    expect(states().at(-1)).toBe('listening')
    vi.advanceTimersByTime(1_000)
    expect(states().at(-1)).toBe('closed')
  } finally {
    t.disconnect()
    await vi.runAllTimersAsync()
  }
})

it('stops queued playback as soon as the microphone hears the person', async () => {
  vi.useFakeTimers()
  vi.mocked(routeThroughWebRtc).mockResolvedValue({ close: vi.fn() })
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } })
  vi.stubGlobal('AudioContext', FakeAudioContext)
  vi.stubGlobal('WebSocket', FakeSocket)
  const transport = new GeminiWebSocketTransport()
  const connected = transport.connect(grant, vi.fn())
  await Promise.resolve()
  const send = (message: unknown) => FakeSocket.instance.onmessage!({ data: JSON.stringify(message) })
  try {
    await send({ setupComplete: {} })
    await connected
    const [output, input] = FakeAudioContext.instances
    const chunk = { serverContent: { modelTurn: { parts: [{ inlineData: {
      mimeType: 'audio/pcm;rate=24000', data: Buffer.alloc(4800).toString('base64')
    } }] } } }
    await send(chunk)
    const source = output!.createBufferSource.mock.results[0]!.value
    input!.processor.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(4096).fill(0.2) } })
    expect(source.stop).toHaveBeenCalledOnce()
    await send(chunk)
    expect(output!.createBufferSource).toHaveBeenCalledOnce()
  } finally {
    transport.disconnect()
    await vi.runAllTimersAsync()
  }
})

it('filters returned speaker audio without cutting off playback and still lets louder speech interrupt', async () => {
  vi.useFakeTimers()
  vi.mocked(routeThroughWebRtc).mockResolvedValue({ close: vi.fn() })
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } })
  vi.stubGlobal('AudioContext', FakeAudioContext)
  vi.stubGlobal('WebSocket', FakeSocket)
  const events = vi.fn()
  const transport = new GeminiWebSocketTransport()
  const configured = { ...grant, language: 'pt' }
  const connected = transport.connect(configured, events)
  await Promise.resolve()
  const ws = FakeSocket.instance
  const send = (message: unknown) => ws.onmessage!({ data: JSON.stringify(message) })
  const content = (value: unknown) => send({ serverContent: value })
  const chunk = { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAA=' } }] } }
  try {
    ws.onopen!()
    expect(JSON.parse(ws.send.mock.calls[0]![0]).setup.inputAudioTranscription).toEqual({ languageCodes: ['pt'] })
    await send({ setupComplete: {} })
    await connected
    const [output, input] = FakeAudioContext.instances
    const capture = (rms: number) => input!.processor.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(4096).fill(rms) } })
    await content(chunk)
    const source = output!.createBufferSource.mock.results[0]!.value
    output!.playbackRms = 0.25
    capture(0.06)
    const audio = JSON.parse(ws.send.mock.lastCall![0]).realtimeInput.audio.data
    expect(Buffer.from(audio, 'base64').every((byte) => byte === 0)).toBe(true)
    expect(source.stop).not.toHaveBeenCalled()
    await content({ inputTranscription: { text: 'Background audio', finished: true } })
    expect(events).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'transcript', role: 'user' }))
    capture(0.3)
    expect(source.stop).toHaveBeenCalledOnce()
    await content({ inputTranscription: { text: 'Agora pode falar.', finished: true } })
    expect(events).toHaveBeenCalledWith({ type: 'transcript', role: 'user', text: 'Agora pode falar.', final: true })
  } finally {
    transport.disconnect()
    await vi.runAllTimersAsync()
  }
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

    vi.advanceTimersByTime(251)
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
