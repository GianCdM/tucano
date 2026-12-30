// Chromium (Chrome, Android Chrome, Electron) only feeds audio received on an RTCPeerConnection to the
// microphone's echo canceller; audio played straight from an AudioContext is invisible to it, so the
// mic hears the model's own voice and the model answers itself (crbug.com/687574). Routing playback
// through a local peer-connection pair and an <audio> element puts it on the path the canceller sees.

export interface AecLoopback {
  close(): void
}

const isConnected = (pc: RTCPeerConnection): boolean =>
  pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed'

/**
 * Moves `bus` from `ctx.destination` to a WebRTC loopback once it is actually playing. Until then, and
 * whenever the loopback can't come up within `timeoutMs`, audio keeps going straight to the speakers:
 * echo is better than silence. Resolves null on fallback.
 */
export async function routeThroughWebRtc(
  ctx: AudioContext,
  bus: AudioNode,
  timeoutMs = 2000
): Promise<AecLoopback | null> {
  if (typeof RTCPeerConnection === 'undefined' || typeof ctx.createMediaStreamDestination !== 'function') return null

  const dest = ctx.createMediaStreamDestination()
  const sender = new RTCPeerConnection()
  const receiver = new RTCPeerConnection()
  const audio = new Audio()
  const close = (): void => {
    audio.pause()
    audio.srcObject = null
    sender.close()
    receiver.close()
  }

  try {
    sender.onicecandidate = (e) => {
      if (e.candidate) void receiver.addIceCandidate(e.candidate).catch(() => {})
    }
    receiver.onicecandidate = (e) => {
      if (e.candidate) void sender.addIceCandidate(e.candidate).catch(() => {})
    }
    const remote = new Promise<MediaStream>((resolve) => {
      receiver.ontrack = (e) => resolve(e.streams[0] ?? new MediaStream([e.track]))
    })
    const connected = new Promise<void>((resolve, reject) => {
      receiver.oniceconnectionstatechange = () => {
        if (isConnected(receiver)) resolve()
        else if (receiver.iceConnectionState === 'failed') reject(new Error('ice failed'))
      }
    })
    for (const track of dest.stream.getAudioTracks()) sender.addTrack(track, dest.stream)

    const ready = (async () => {
      const offer = await sender.createOffer()
      await sender.setLocalDescription(offer)
      await receiver.setRemoteDescription(offer)
      const answer = await receiver.createAnswer()
      await receiver.setLocalDescription(answer)
      await sender.setRemoteDescription(answer)
      audio.srcObject = await remote
      await connected
      await audio.play()
    })()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), timeoutMs)
    })
    try {
      await Promise.race([ready, timeout])
    } finally {
      clearTimeout(timer)
    }
  } catch {
    close()
    return null
  }

  // Switch in the same tick so nothing plays twice or drops.
  bus.connect(dest)
  bus.disconnect(ctx.destination)
  return { close }
}
