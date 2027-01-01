// The one live voice call, outside any screen: it belongs to the conversation it started in and keeps
// going while the person looks at other ones. The session runs in VoiceCallHost (mounted once by the
// app); the composer of that conversation turns into its controls, other composers show a strip back.
import { useSyncExternalStore } from 'react'
import type { RealtimeState } from './realtime'

export interface CallLine {
  id: number
  role: 'user' | 'assistant'
  text: string
  final: boolean
}

export interface CallWait {
  name: string // who is working on the request
  since: number
  background?: boolean
}

export interface CallView {
  state: RealtimeState
  reason?: string
  error: string
  muted: boolean
  typing: boolean
  userSpeaking: boolean
  level: number
  inputCaption?: { text: string; final: boolean }
  outputCaption?: string
  items: CallLine[]
  waits: CallWait[]
  elapsedSec: number
  sessionId: string
}

export interface CallControls {
  end(): void
  toggleMute(): void
  setTyping(on: boolean): void
  sendText(text: string): void
}

interface CallSnapshot {
  conversationId?: string // Settings previews have no conversation
  threadId?: string
  key: number // a new call in the same place still starts fresh
  view?: CallView
}

let snapshot: CallSnapshot | null = null
let controls: CallControls | null = null
let seq = 0
const listeners = new Set<() => void>()
const emit = (): void => listeners.forEach((l) => l())

export function startCall(conversationId?: string, threadId?: string): number {
  snapshot = { conversationId, threadId, key: ++seq }
  controls = null
  emit()
  return seq
}

// Drops the call from the screen. The session itself stops when its host unmounts.
export function clearCall(): void {
  if (!snapshot) return
  snapshot = null
  controls = null
  emit()
}

export function closeVoiceTest(): void {
  if (snapshot && snapshot.conversationId === undefined) clearCall()
}

export function publishCall(key: number, view: CallView, next: CallControls): void {
  if (!snapshot || snapshot.key !== key) return
  snapshot = { ...snapshot, view }
  controls = next
  emit()
}

export const callControls = (): CallControls | null => controls

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

// Pick primitives (or stable objects) from the call: the component redraws only when they change.
export function useCall<T>(pick: (call: CallSnapshot | null) => T): T {
  const read = (): T => pick(snapshot)
  return useSyncExternalStore(subscribe, read, read)
}

export type CallPhase = 'connecting' | 'listen' | 'talk' | 'think' | 'speak' | 'wait' | 'type' | 'closed'

// What the bar shows now. Thinking: the person's last line is final and Eco hasn't answered it yet.
export function callPhase(view: CallView | undefined): CallPhase {
  if (!view || view.state === 'connecting') return 'connecting'
  if (view.state === 'closed') return 'closed'
  if (view.state === 'speaking') return 'speak'
  if (view.typing) return 'type'
  if (view.userSpeaking && !view.muted) return 'talk'
  const last = view.items.at(-1)
  if (last?.role === 'user' && last.final) return 'think'
  if (last?.role === 'user' && !last.final) return 'listen'
  if (view.waits.some((p) => !p.background)) return 'wait'
  return 'listen'
}
