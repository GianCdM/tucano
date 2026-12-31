// The voice call's model and voice are picked from lists: the models the key can open live (the recommended
// one first, one's own typed when it isn't listed) and the provider's voices, with "the model's default".
import { parseHTML } from 'linkedom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { basicRealtimeOptions, type RealtimeOptions } from '../src/shared/realtime'
import { setLang } from '../src/shared/lang'

const { window, document } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })
vi.mock('open-bot-avatar/dom', () => ({ mountAvatar: () => new Proxy({}, { get: () => () => {} }) }))

const { createRoot } = await import('react-dom/client')
const { VoicePickers, voiceLabel } = await import('../src/renderer/src/components/Pages')

const listed: RealtimeOptions = {
  models: [{ id: 'gemini-4-live' }, { id: 'gemini-live-1' }, { id: 'gemini-3.8-live' }],
  voices: [{ id: 'v-ana', name: 'Ana', style: 'Calm narrator', gender: 'female' }, { id: 'Puck', name: 'Puck', style: 'upbeat' }],
  listed: { models: true, voices: true }
}

let root: Root
const apply = vi.fn(async () => {})
const show = async (pSettings: { model?: string; voice?: string }, options = listed, provider: 'gemini' | 'openai' = 'gemini'): Promise<void> => {
  await act(async () => root.render(<VoicePickers provider={provider} pSettings={pSettings} options={options} saving={false} apply={apply} />))
}
const select = (label: string): HTMLSelectElement => document.querySelector(`select[aria-label="${label}"]`) as unknown as HTMLSelectElement
const optionsOf = (label: string): string[] => [...select(label).querySelectorAll('option')].map((o) => o.textContent ?? '')
const pick = async (label: string, value: string): Promise<void> => {
  const props = Object.entries(select(label)).find(([k]) => k.startsWith('__reactProps'))![1] as unknown as { onChange: (e: unknown) => void }
  await act(async () => props.onChange({ target: { value } }))
}

beforeEach(() => {
  setLang('pt')
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.clearAllMocks()
  setLang('en')
})

describe('the voice call settings lists', () => {
  it('offers the live models with the recommended first and a way to type another', async () => {
    await show({})
    expect(optionsOf('Modelo')).toEqual(['gemini-4-live (recomendado)', 'gemini-live-1', 'gemini-3.8-live', 'Outro…'])
    expect(document.querySelector('input[aria-label="Outro…"]')).toBeNull()
    await pick('Modelo', 'gemini-live-1')
    expect(apply).toHaveBeenCalledWith({ provider: 'gemini', providerSettings: { model: 'gemini-live-1' } })
    await pick('Modelo', '') // the recommended: back to following the default
    expect(apply).toHaveBeenLastCalledWith({ provider: 'gemini', providerSettings: { model: '' } })
    await pick('Modelo', '__own')
    expect(document.querySelector('input[aria-label="Outro…"]')).not.toBeNull()
  })

  it('shows a model typed before, not listed, in the field for one of your own; the old default as none', async () => {
    await show({ model: 'gemini-x-preview' })
    expect((document.querySelector('input[aria-label="Outro…"]') as unknown as HTMLInputElement).getAttribute('value')).toBe('gemini-x-preview')
    await show({ model: 'gemini-2.5-flash-native-audio-preview-12-2025' })
    expect(document.querySelector('input[aria-label="Outro…"]')).toBeNull()
  })

  it("offers the voices with how they sound and their gender, and the model's default first", async () => {
    await show({})
    expect(optionsOf('Voz')).toEqual(['Padrão do modelo', 'Ana · Calm narrator · feminina', 'Puck · Animada'])
    await pick('Voz', 'v-ana')
    expect(apply).toHaveBeenCalledWith({ provider: 'gemini', providerSettings: { voice: 'v-ana' } })
    await show({ voice: 'Kore' }) // one saved before that the list doesn't have stays shown
    expect(optionsOf('Voz')).toContain('Kore')
  })

  it("says when the lists are the basic ones, from Google's documentation", async () => {
    await show({}, basicRealtimeOptions('gemini'))
    const text = document.getElementById('root')!.textContent ?? ''
    expect(text).toContain('Lista básica')
    expect(optionsOf('Voz')).toContain('Zephyr · Brilhante')
    expect(optionsOf('Modelo')[0]).toBe('gemini-4-live (recomendado)')
    setLang('en')
    expect(voiceLabel({ id: 'Kore', name: 'Kore', style: 'firm' })).toBe('Kore · Firm')
  })

  it("offers OpenAI's models and documented voices, saved as OpenAI's", async () => {
    await show({}, basicRealtimeOptions('openai'), 'openai')
    expect(optionsOf('Modelo')).toEqual(['gpt-realtime-2.1-mini (recomendado)', 'gpt-realtime-2.1', 'gpt-realtime-1.5', 'Outro…'])
    expect(optionsOf('Voz').slice(0, 3)).toEqual(['Padrão (marin)', 'marin', 'cedar'])
    expect(document.getElementById('root')!.textContent).toContain('documentação dela')
    await pick('Voz', 'cedar')
    expect(apply).toHaveBeenCalledWith({ provider: 'openai', providerSettings: { voice: 'cedar' } })
    await pick('Modelo', 'gpt-realtime-2.1')
    expect(apply).toHaveBeenLastCalledWith({ provider: 'openai', providerSettings: { model: 'gpt-realtime-2.1' } })
  })
})
