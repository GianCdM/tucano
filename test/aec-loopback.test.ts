import { afterEach, describe, expect, it, vi } from 'vitest'
import { routeThroughWebRtc } from '../src/renderer/src/realtime/aec-loopback'

// Minimal stand-ins for the browser APIs: a peer pair that "connects" (or never does) and an <audio>.
class FakePeer {
  static connects = true
  static earlyCandidates = false
  remoteDescription: { type: string } | null = null
  candidates: unknown[] = []
  static all: FakePeer[] = []
  iceConnectionState = 'new'
  closed = false
  onicecandidate: ((e: { candidate: unknown }) => void) | null = null
  ontrack: ((e: { streams: unknown[]; track: unknown }) => void) | null = null
  oniceconnectionstatechange: (() => void) | null = null
  constructor() {
    FakePeer.all.push(this)
  }
  addTrack(): void {}
  async createOffer() {
    return { type: 'offer', sdp: '' }
  }
  async createAnswer() {
    return { type: 'answer', sdp: '' }
  }
  async setLocalDescription(d: { type: string }): Promise<void> {
    if (FakePeer.earlyCandidates) this.onicecandidate?.({ candidate: d.type })
  }
  async setRemoteDescription(d: { type: string }): Promise<void> {
    this.remoteDescription = d
    if (d.type !== 'offer') return
    // this is the receiving side
    setTimeout(() => {
      this.ontrack?.({ streams: [{ id: 'remote' }], track: {} })
      if (!FakePeer.connects || (FakePeer.earlyCandidates && !FakePeer.all.every((p) => p.candidates.length))) return
      this.iceConnectionState = 'connected'
      this.oniceconnectionstatechange?.()
    }, 0)
  }
  async addIceCandidate(candidate: unknown): Promise<void> {
    if (!this.remoteDescription) throw new DOMException('Remote description missing', 'InvalidStateError')
    this.candidates.push(candidate)
  }
  close(): void {
    this.closed = true
  }
}

class FakeAudio {
  srcObject: unknown = null
  playing = false
  async play(): Promise<void> {
    this.playing = true
  }
  pause(): void {
    this.playing = false
  }
}

const makeCtx = () => {
  const dest = { stream: { getAudioTracks: () => [{ kind: 'audio', stop: vi.fn() }] } }
  const ctx = { destination: { id: 'speakers' }, createMediaStreamDestination: () => dest }
  const bus = { connect: vi.fn(), disconnect: vi.fn() }
  return { ctx: ctx as unknown as AudioContext, bus: bus as unknown as AudioNode & typeof bus, dest }
}

describe('routeThroughWebRtc (echo cancellation for model playback)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    FakePeer.all = []
    FakePeer.connects = true
    FakePeer.earlyCandidates = false
  })

  it('moves playback from the speakers onto the WebRTC loopback once it plays', async () => {
    vi.stubGlobal('RTCPeerConnection', FakePeer)
    vi.stubGlobal('Audio', FakeAudio)
    const { ctx, bus, dest } = makeCtx()

    const loop = await routeThroughWebRtc(ctx, bus, 500)

    expect(loop).not.toBeNull()
    expect(bus.connect).toHaveBeenCalledWith(dest)
    expect(bus.disconnect).toHaveBeenCalledWith(ctx.destination)
    loop?.close()
    expect(FakePeer.all.every((p) => p.closed)).toBe(true)
  })

  it('keeps candidates that arrive before either remote description is installed', async () => {
    vi.stubGlobal('RTCPeerConnection', FakePeer)
    vi.stubGlobal('Audio', FakeAudio)
    FakePeer.earlyCandidates = true
    const { ctx, bus, dest } = makeCtx()

    const loop = await routeThroughWebRtc(ctx, bus, 100)

    expect(loop).not.toBeNull()
    expect(FakePeer.all.map((peer) => peer.candidates)).toEqual([['answer'], ['offer']])
    expect(bus.connect).toHaveBeenCalledWith(dest)
    loop?.close()
  })

  it('keeps playing straight to the speakers when the loopback never connects', async () => {
    vi.stubGlobal('RTCPeerConnection', FakePeer)
    vi.stubGlobal('Audio', FakeAudio)
    FakePeer.connects = false
    const { ctx, bus } = makeCtx()

    const loop = await routeThroughWebRtc(ctx, bus, 50)

    expect(loop).toBeNull()
    expect(bus.connect).not.toHaveBeenCalled()
    expect(bus.disconnect).not.toHaveBeenCalled()
    expect(FakePeer.all.every((p) => p.closed)).toBe(true)
  })

  it('does nothing where WebRTC is unavailable', async () => {
    vi.stubGlobal('RTCPeerConnection', undefined)
    const { ctx, bus } = makeCtx()
    expect(await routeThroughWebRtc(ctx, bus)).toBeNull()
    expect(bus.connect).not.toHaveBeenCalled()
  })
})
