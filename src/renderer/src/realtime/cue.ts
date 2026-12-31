// The short tones of a call: "join" when the line opens (ready, or the mic back on) and "leave" when it
// closes (call ended, or muted), like stepping into and out of a call. Synthesized here so there's no
// asset to ship, and played by the transport on the same output as the voice, so the echo canceller
// knows them and the mic doesn't send them to the model as speech.
import type { RealtimeState } from './transport'

export type CueKind = 'join' | 'leave'

const LOW = 523.25 // C5
const HIGH = 783.99 // G5
const NOTE = 0.09 // seconds per note
const GAP = 0.03
const PEAK = 0.12

/** Schedules the two notes of a cue on `dest`; returns when it ends, in the context's time. */
export function scheduleCue(ctx: BaseAudioContext, dest: AudioNode, kind: CueKind): number {
  const notes = kind === 'join' ? [LOW, HIGH] : [HIGH, LOW]
  let t = ctx.currentTime + 0.02
  for (const freq of notes) {
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = 'sine'
    osc.frequency.setValueAtTime(freq, t)
    // A quick rise and fall: a hard start or stop on a sine clicks.
    gain.gain.setValueAtTime(0, t)
    gain.gain.linearRampToValueAtTime(PEAK, t + 0.01)
    gain.gain.exponentialRampToValueAtTime(0.0001, t + NOTE)
    osc.connect(gain)
    gain.connect(dest)
    osc.start(t)
    osc.stop(t + NOTE + 0.01)
    t += NOTE + GAP
  }
  return t
}

/**
 * The cue a session state change calls for. `joined` says the line had opened: "join" only the first
 * time it does, "leave" only when an opened call closes. A restart isn't an end (a new call follows).
 */
export function stateCue(state: RealtimeState, reason: string | undefined, joined: boolean): CueKind | null {
  if (state === 'listening' && !joined) return 'join'
  if (state === 'closed' && joined && reason !== 'restart') return 'leave'
  return null
}
