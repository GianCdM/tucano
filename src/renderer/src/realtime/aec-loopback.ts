// Put Gemini's Web Audio playback on a received WebRTC track, which lets the browser use it
// as a playout reference for microphone echo cancellation across different browser audio paths.

export interface AecLoopback {
  close(): void
}

const isConnected = (pc: RTCPeerConnection): boolean =>
  pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed'

function forwardCandidates(from: RTCPeerConnection, to: RTCPeerConnection): () => void {
  const pending: RTCIceCandidate[] = []
  const add = (candidate: RTCIceCandidate): void => {
    void to.addIceCandidate(candidate).catch(() => {})
  }
  from.onicecandidate = ({ candidate }) => {
    if (!candidate) return
    // Some browsers gather candidates before the other peer has installed the SDP.
    if (to.remoteDescription) add(candidate)
    else pending.push(candidate)
  }
  return () => pending.splice(0).forEach(add)
}

/**
 * Moves `bus` from `ctx.destination` to a WebRTC loopback once it is actually playing.
 * Resolves null on fallback, leaving the bus connected to the speakers.
 */
export async function routeThroughWebRtc(
  ctx: AudioContext,
  bus: AudioNode,
  timeoutMs = 2000
): Promise<AecLoopback | null> {
  if (typeof RTCPeerConnection === 'undefined' || typeof ctx.createMediaStreamDestination !== 'function') return null

  const dispose: Array<() => void> = []
  const close = (): void => {
    for (const release of dispose.splice(0).reverse()) release()
  }

  try {
    const dest = ctx.createMediaStreamDestination()
    const tracks = dest.stream.getAudioTracks()
    dispose.push(() => tracks.forEach((track) => track.stop()))
    const sender = new RTCPeerConnection()
    dispose.push(() => sender.close())
    const receiver = new RTCPeerConnection()
    dispose.push(() => receiver.close())
    const audio = new Audio()
    dispose.push(() => {
      audio.pause()
      audio.srcObject = null
    })

    const flushReceiverCandidates = forwardCandidates(sender, receiver)
    const flushSenderCandidates = forwardCandidates(receiver, sender)
    const remote = new Promise<MediaStream>((resolve) => {
      receiver.ontrack = (e) => resolve(e.streams[0] ?? new MediaStream([e.track]))
    })
    const connected = new Promise<void>((resolve, reject) => {
      receiver.oniceconnectionstatechange = () => {
        if (isConnected(receiver)) resolve()
        else if (receiver.iceConnectionState === 'failed') reject(new Error('ice failed'))
      }
    })
    for (const track of tracks) sender.addTrack(track, dest.stream)

    const negotiate = async (): Promise<void> => {
      const offer = await sender.createOffer()
      await sender.setLocalDescription(offer)
      await receiver.setRemoteDescription(offer)
      flushReceiverCandidates()
      const answer = await receiver.createAnswer()
      await receiver.setLocalDescription(answer)
      await sender.setRemoteDescription(answer)
      flushSenderCandidates()
      audio.srcObject = await remote
      await audio.play()
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), timeoutMs)
    })
    try {
      await Promise.race([Promise.all([negotiate(), connected]), timeout])
    } finally {
      clearTimeout(timer)
    }

    // Switch in the same tick so nothing plays twice or drops.
    bus.connect(dest)
    bus.disconnect(ctx.destination)
    dispose.push(() => bus.disconnect(dest))
    return { close }
  } catch {
    close()
    return null
  }
}
