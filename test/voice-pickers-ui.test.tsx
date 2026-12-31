// The voice call's model and voice are picked with the same Select and "Other model…" pattern as the agents'
// model picker: a curated short list per provider (recommended first), key check marking any model the key lacks,
// and an existing custom model or voice kept under "Other model…" / "Other voice…".
import { parseHTML } from 'linkedom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import type { State } from '../src/renderer/src/store'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { basicRealtimeOptions, checkedVoiceModels, type RealtimeOptions } from '../src/shared/realtime'
import { setLang } from '../src/shared/lang'

const { window, document } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })
Object.assign(window, { innerWidth: 1280, innerHeight: 800 })
window.HTMLElement.prototype.getBoundingClientRect = () => ({ top: 100, bottom: 136, left: 100, right: 360, width: 260, height: 36, x: 100, y: 100, toJSON: () => ({}) })
Object.assign(globalThis, {
  requestAnimationFrame: (f: () => void) => setTimeout(f, 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  ResizeObserver: class {
    observe(): void {}
    disconnect(): void {}
  }
})
let settingsState: State
vi.mock('../src/renderer/src/store', async (original) => {
  const real = await original<typeof import('../src/renderer/src/store')>()
  return { ...real, useStore: <T,>(select: (state: State) => T): T => select(settingsState) }
})
vi.mock('open-bot-avatar/dom', () => ({ mountAvatar: () => new Proxy({}, { get: () => () => {} }) }))

const { createRoot } = await import('react-dom/client')
const { getState } = await import('../src/renderer/src/store')
const { VoiceConversationCard, VoiceModelPicker, VoicePicker, voiceLabel } = await import('../src/renderer/src/components/Pages')

const listed: RealtimeOptions = {
  models: [{ id: 'gemini-4-live' }, { id: 'gemini-live-1' }],
  voices: [{ id: 'v-ana', name: 'Ana', style: 'Calm narrator', gender: 'female' }, { id: 'Puck', name: 'Puck', style: 'upbeat' }],
  listed: { models: false, voices: true }
}

let root: Root
const apply = vi.fn(async () => {})
const show = async (pSettings: { model?: string; voice?: string }, options = listed, provider: 'gemini' | 'openai' = 'gemini'): Promise<void> => {
  const props = { provider, pSettings, options, saving: false, apply }
  await act(async () => root.render(<><VoiceModelPicker {...props} /><VoicePicker {...props} /></>))
}
const trigger = (label: string): HTMLElement => document.querySelector(`.select__trigger[aria-label="${label}"]`) as unknown as HTMLElement
const triggerText = (label: string): string => trigger(label)?.textContent?.trim() ?? ''
const optionsOf = async (label: string): Promise<string[]> => {
  const btn = trigger(label)
  if (btn.getAttribute('aria-expanded') !== 'true') await act(async () => btn.click())
  const names = [...document.querySelectorAll('[role="option"] .select__label')].map((o) => o.textContent ?? '')
  await act(async () => btn.click())
  return names
}
const pick = async (label: string, optionLabel: string): Promise<void> => {
  const btn = trigger(label)
  if (btn.getAttribute('aria-expanded') !== 'true') await act(async () => btn.click())
  const opt = [...document.querySelectorAll('[role="option"]')].find((o) => o.querySelector('.select__label')?.textContent === optionLabel) as HTMLElement | undefined
  if (!opt) throw new Error(`missing option "${optionLabel}" in ${label}`)
  await act(async () => opt.click())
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
  it('shows provider, model and key in order, with a test-only call label', () => {
    const state = getState()
    settingsState = { ...state, settings: {
      ...state.settings,
      realtime: { enabled: true, provider: 'openai', providers: { openai: { model: 'gpt-realtime-2.1' } } },
      realtimeKeys: { openai: true, gemini: false }
    } }
    const markup = renderToStaticMarkup(<VoiceConversationCard />)
    const fields = ['aria-label="Provedor"', 'aria-label="Modelo"', 'aria-label="Chave do OpenAI"']
    expect(fields.every((field) => markup.includes(field))).toBe(true)
    expect(fields.map((field) => markup.indexOf(field))).toEqual(fields.map((field) => markup.indexOf(field)).sort((a, b) => a - b))
    expect(markup).toContain('OpenAI · gpt-realtime-2.1')
    expect(markup).toContain('Testar conversa por voz')
  })

  it('offers the curated models with the default first and "Outro modelo…" last, reusing the agents pattern', async () => {
    await show({})
    expect(triggerText('Modelo')).toBe('Google · gemini-4-live')
    expect(await optionsOf('Modelo')).toEqual(['Google · gemini-4-live', 'Google · gemini-live-1', 'Outro modelo…'])
    expect(document.querySelector('input[aria-label="Outro modelo…"]')).toBeNull()

    await pick('Modelo', 'Google · gemini-live-1')
    expect(apply).toHaveBeenCalledWith({ provider: 'gemini', providerSettings: { model: 'gemini-live-1' } })

    await pick('Modelo', 'Google · gemini-4-live')
    expect(apply).toHaveBeenLastCalledWith({ provider: 'gemini', providerSettings: { model: '' } })

    await pick('Modelo', 'Outro modelo…')
    const input = document.querySelector('input[aria-label="Outro modelo…"]') as unknown as HTMLInputElement
    expect(input).not.toBeNull()
    expect(input.getAttribute('placeholder')).toBe('O nome exato do modelo')

    // Switching providers while typing does not carry "Outro modelo…" over to the other provider.
    await show({}, basicRealtimeOptions('openai'), 'openai')
    expect(triggerText('Modelo')).toBe('OpenAI · gpt-realtime-2.1-mini')
    expect(document.querySelector('input[aria-label="Outro modelo…"]')).toBeNull()
  })

  it('keeps a saved model outside the curated list under "Outro modelo…", while past defaults follow the default', async () => {
    await show({ model: 'gemini-x-preview' })
    expect(triggerText('Modelo')).toBe('Outro modelo…')
    const input = document.querySelector('input[aria-label="Outro modelo…"]') as unknown as HTMLInputElement
    expect(input).not.toBeNull()
    expect(input.getAttribute('value')).toBe('gemini-x-preview')
    expect(apply).not.toHaveBeenCalled()

    await show({ model: 'gemini-2.5-flash-native-audio-preview-12-2025' })
    expect(triggerText('Modelo')).toBe('Google · gemini-4-live')
    expect(document.querySelector('input[aria-label="Outro modelo…"]')).toBeNull()
  })

  it('offers the voices in the searchable Select with how they sound, their gender, and "Outra voz…" last', async () => {
    await show({})
    expect(await optionsOf('Voz')).toEqual(['Padrão do modelo', 'Ana · Calm narrator · feminina', 'Puck · Animada', 'Outra voz…'])
    await pick('Voz', 'Ana · Calm narrator · feminina')
    expect(apply).toHaveBeenCalledWith({ provider: 'gemini', providerSettings: { voice: 'v-ana' } })

    // A voice saved outside the list stays kept under "Outra voz…".
    await show({ voice: 'CustomVoice' })
    expect(triggerText('Voz')).toBe('Outra voz…')
    expect((document.querySelector('input[aria-label="Outra voz…"]') as unknown as HTMLInputElement).getAttribute('value')).toBe('CustomVoice')
  })

  it("shows the curated list when the key couldn't be checked, and warns when a listed model is missing on the key", async () => {
    await show({}, basicRealtimeOptions('gemini'))
    const text = document.getElementById('root')!.textContent ?? ''
    expect(text).toContain('Os modelos que funcionam na conversa por voz')
    expect(await optionsOf('Voz')).toContain('Zephyr · Brilhante')
    expect(await optionsOf('Modelo')).toEqual(['Google · gemini-4-live', 'Google · gemini-live-1', 'Outro modelo…'])

    const checked: RealtimeOptions = {
      ...basicRealtimeOptions('openai'),
      models: checkedVoiceModels('openai', ['gpt-realtime-2.1-mini']),
      listed: { models: true, voices: false }
    }
    await show({ model: 'gpt-realtime-2.1' }, checked, 'openai')
    expect(await optionsOf('Modelo')).toEqual(['OpenAI · gpt-realtime-2.1-mini', 'OpenAI · gpt-realtime-2.1 · fora desta chave', 'Outro modelo…'])
    expect(document.getElementById('root')!.textContent).toContain('Esta chave não tem o gpt-realtime-2.1')

    setLang('en')
    expect(voiceLabel({ id: 'Kore', name: 'Kore', style: 'firm' })).toBe('Kore · Firm')
  })

  it("offers OpenAI's curated models and documented voices, saved as OpenAI's", async () => {
    await show({}, basicRealtimeOptions('openai'), 'openai')
    expect(await optionsOf('Modelo')).toEqual(['OpenAI · gpt-realtime-2.1-mini', 'OpenAI · gpt-realtime-2.1', 'Outro modelo…'])
    expect((await optionsOf('Voz')).slice(0, 3)).toEqual(['Padrão (marin)', 'marin', 'cedar'])
    expect((await optionsOf('Voz')).at(-1)).toBe('Outra voz…')
    expect(document.getElementById('root')!.textContent).toContain('documentação dela')
    await pick('Voz', 'cedar')
    expect(apply).toHaveBeenCalledWith({ provider: 'openai', providerSettings: { voice: 'cedar' } })
    await pick('Modelo', 'OpenAI · gpt-realtime-2.1')
    expect(apply).toHaveBeenLastCalledWith({ provider: 'openai', providerSettings: { model: 'gpt-realtime-2.1' } })
  })
})
