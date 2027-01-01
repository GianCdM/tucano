import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Agent, Message } from '../src/shared/types'
import type { State } from '../src/renderer/src/store'
import { setLang } from '../src/shared/lang'

let state: State
vi.mock('../src/renderer/src/store', async (original) => {
  const real = await original<typeof import('../src/renderer/src/store')>()
  return {
    ...real,
    useStore: <T,>(select: (s: State) => T): T => select(state),
    useLiveText: (message: Message) => message.text
  }
})
const { getState } = await import('../src/renderer/src/store')
const { MessageRow } = await import('../src/renderer/src/components/Conversation')

const typed: Message = {
  id: 'request', conversationId: 'channel', author: { kind: 'person', id: 'caller' },
  text: 'Check the report.', at: 1000
}
const row = (message: Message): string => renderToStaticMarkup(<MessageRow message={message} grouped={false} />)

beforeEach(() => {
  state = { ...getState(), you: 'caller', agents: [{ id: 'recipient', handle: 'recipient' } as Agent] }
  setLang('en')
})
afterEach(() => setLang('pt'))

it.each(['leve', 'completo'] as const)('shows only the wave next to an exact transcript in %s', (viewMode) => {
  state.settings = { ...state.settings, viewMode }
  const spoken = row({ ...typed, voiceRelayBrief: { original: typed.text, agentId: 'recipient' } })
  expect(spoken).toContain('aria-label="Spoken message"')
  expect(spoken).not.toContain('@recipient')
  expect(spoken.replace(' msg--voice', '').replace(/<span class="voice-message-mark"[^>]*><svg[\s\S]*?<\/svg><\/span>/, '')).toBe(
    row(typed)
  )
})

it('reveals the original of a rewrite only from the wave', () => {
  const spoken = row({ ...typed, voiceRelayBrief: { original: 'Can you take a look at the report?', rewrittenBy: 'tuca' } })
  expect(spoken).toMatch(/<button[^>]*class="voice-message-mark"[^>]*aria-expanded="false"/)
  expect(spoken).not.toContain('rewritten by')
  expect(spoken).not.toContain('Can you take a look at the report?')
})
