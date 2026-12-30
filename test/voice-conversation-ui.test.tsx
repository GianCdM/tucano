import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { setLang } from '../src/shared/lang'

const state = {
  settings: {
    realtime: { enabled: false, provider: 'gemini' as const },
    realtimeKeys: { gemini: false }
  }
}

vi.mock('../src/renderer/src/store', () => ({
  useStore: (sel: (s: typeof state) => unknown) => sel(state),
  navigate: vi.fn(),
  realtimeStart: vi.fn()
}))

vi.mock('../src/renderer/src/voice', () => ({
  canRecord: () => true
}))

import { VoiceConversationButton, VoiceConversationModal } from '../src/renderer/src/components/VoiceConversation'

describe('VoiceConversation UI', () => {
  afterEach(() => {
    setLang('en')
    state.settings = {
      realtime: { enabled: false, provider: 'gemini' },
      realtimeKeys: { gemini: false }
    }
  })

  it('hides the composer button when voice conversation is disabled', () => {
    const html = renderToStaticMarkup(<VoiceConversationButton />)
    expect(html).toBe('')
  })

  it('renders the composer button with localized label when enabled', () => {
    state.settings = {
      realtime: { enabled: true, provider: 'gemini' },
      realtimeKeys: { gemini: true }
    }

    setLang('pt')
    const ptHtml = renderToStaticMarkup(<VoiceConversationButton />)
    expect(ptHtml).toContain('Conversar por voz')
    expect(ptHtml).toContain('voice-conv-btn')

    setLang('en')
    const enHtml = renderToStaticMarkup(<VoiceConversationButton />)
    expect(enHtml).toContain('Talk by voice')
  })

  it('renders the voice modal with animated orb and transcript area in pt and en', () => {
    setLang('pt')
    const ptModal = renderToStaticMarkup(<VoiceConversationModal onClose={() => {}} />)
    expect(ptModal).toContain('Conversa por voz')
    expect(ptModal).toContain('voice-orb')
    expect(ptModal).toContain('voice-transcript')

    setLang('en')
    const enModal = renderToStaticMarkup(<VoiceConversationModal onClose={() => {}} />)
    expect(enModal).toContain('Voice conversation')
    expect(enModal).toContain('voice-orb')
  })
})
