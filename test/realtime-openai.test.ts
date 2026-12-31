// OpenAI Realtime as the second voice provider: the core mints a short-lived client secret carrying the whole
// session, so the window opens the call over WebRTC without the key. Its errors are said so the person can act.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openaiProvider } from '../src/core/realtime'
import { setLang } from '../src/shared/lang'
import { openaiProblem } from '../src/shared/openai-realtime'
import type { RealtimeConfigView, RealtimeOptions, RealtimeSessionGrant } from '../src/shared/realtime'
import { bootCore } from './helpers/core'

const input = {
  apiKey: 'sk-test-123',
  model: '',
  idleTimeoutSec: 60,
  conversationId: 'conv-1',
  systemPrompt: 'You are Curió.',
  recentTurns: [
    { role: 'user' as const, text: 'Oi', at: 1 },
    { role: 'assistant' as const, text: 'Olá!', at: 2 }
  ],
  tools: [{ name: 'get_state', description: 'Who is who.', parameters: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', properties: { x: { type: 'string' } }, additionalProperties: false } }],
  compressionTokens: 8192,
  language: 'pt',
  vocabulary: ['Tucano', 'Orion', '@orion', 'R&D <Ops>\r\nTeam']
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status })

describe('OpenAI Realtime in the core', () => {
  afterEach(() => {
    setLang('pt')
    vi.unstubAllGlobals()
  })

  it('mints a client secret with the whole session, and gives the window only the secret', async () => {
    let sent: { url: string; headers: Record<string, string>; body: Record<string, any> } | undefined
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      sent = { url: String(url), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) }
      return json(200, { value: 'ek_abc', expires_at: 1_900_000_000, session: {} })
    })
    setLang('en')
    const grant = await openaiProvider.mintSession(input, fetchMock)
    expect(sent?.url).toBe('https://api.openai.com/v1/realtime/client_secrets')
    expect(sent?.headers.Authorization).toBe('Bearer sk-test-123')
    expect(sent?.body.expires_after).toEqual({ anchor: 'created_at', seconds: 120 })
    const s = sent!.body.session
    expect(s.type).toBe('realtime')
    expect(s.model).toBe('gpt-realtime-2.1-mini') // the default when none is picked
    expect(s.audio.output.voice).toBe('marin')
    expect(s.audio.input.transcription).toEqual({ model: 'gpt-transcribe', languages: ['pt'], keywords: ['Tucano', 'Orion', '@orion', 'R&D Ops Team'] })
    expect(s.audio.input.turn_detection).toMatchObject({ type: 'semantic_vad', eagerness: 'low', create_response: true, interrupt_response: true })
    expect(s.audio.input.noise_reduction).toEqual({ type: 'far_field' })
    // Compact: past the context limit the oldest part goes, as Gemini's sliding window.
    expect(s.truncation).toEqual({ type: 'retention_ratio', retention_ratio: 0.7, token_limits: { post_instructions: 8192 } })
    // The MCP's own schemas, without the document-only keys; earlier lines after the instructions.
    expect(s.tools).toEqual([{ type: 'function', name: 'get_state', description: 'Who is who.', parameters: { type: 'object', properties: { x: { type: 'string' } }, additionalProperties: false } }])
    expect(s.instructions).toMatch(/^You are Curió\.\n\nLines spoken in earlier calls[^\n]*\n- Person: Oi\n- Curió: Olá!$/)

    expect(grant).toMatchObject({ transport: 'webrtc', provider: 'openai', endpoint: 'https://api.openai.com/v1/realtime/calls', clientSecret: 'ek_abc', model: 'gpt-realtime-2.1-mini', expiresAt: 1_900_000_000_000 })
    expect(JSON.stringify(grant)).not.toContain('sk-test-123')
  })

  it('uses the model and voice picked', async () => {
    let body: Record<string, any> = {}
    await openaiProvider.mintSession({ ...input, model: 'gpt-realtime-2.1', voice: 'cedar' }, vi.fn(async (_u: string | URL, init?: RequestInit) => {
      body = JSON.parse(String(init?.body))
      return json(200, { value: 'ek_1' })
    }))
    expect(body.session.model).toBe('gpt-realtime-2.1')
    expect(body.session.audio.output.voice).toBe('cedar')
  })

  it('says plainly a key refused, an account out of credit and a model the key cannot use', async () => {
    setLang('pt')
    const fail = (status: number, error: unknown) => openaiProvider.mintSession(input, vi.fn(async () => json(status, { error })))
    await expect(fail(401, { message: 'Incorrect API key provided: sk-tes***123.', type: 'invalid_request_error', code: 'invalid_api_key' })).rejects.toThrow('A OpenAI recusou a chave de API')
    await expect(fail(429, { message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota', code: 'insufficient_quota' })).rejects.toThrow('sem crédito')
    await expect(fail(400, { message: 'The model `gpt-realtime-9` does not exist or you do not have access to it.', type: 'invalid_request_error', code: 'model_not_found' })).rejects.toThrow(/O modelo gpt-realtime-2.1-mini não está disponível/)
    await expect(fail(500, { message: 'Something broke.' })).rejects.toThrow('com a OpenAI: Something broke.')
    // The same words for an error during the call (the window gets them over the data channel, no status).
    expect(openaiProblem(undefined, { type: 'insufficient_quota', code: 'insufficient_quota', message: 'quota' }, 'm').kind).toBe('credit')
    expect(openaiProblem(undefined, { type: 'invalid_request_error', code: 'conversation_already_has_active_response', message: 'busy' }, 'm').kind).toBe('other')
  })

  it("discovers compatible Realtime models and keeps the configured default visible", async () => {
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      expect(String(url)).toBe('https://api.openai.com/v1/models')
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer k')
      return json(200, { data: ['gpt-6', 'gpt-realtime-mini', 'gpt-realtime-2.1-mini', 'gpt-realtime-transcribe', 'gpt-realtime-whisper', 'gpt-realtime-translate', 'gpt-realtime-1.5', 'gpt-4o-mini-realtime-preview', 'gpt-live-1.2', 'gpt-realtime-1.5'].map((id) => ({ id, object: 'model' })) })
    })
    const o = await openaiProvider.listOptions('k', 'pt-BR', fetchMock)
    expect(o.models).toEqual([{ id: 'gpt-realtime-2.1-mini' }, { id: 'gpt-4o-mini-realtime-preview' }, { id: 'gpt-realtime-1.5' }])
    expect(o.listed).toEqual({ models: true, voices: false })
    expect(o.voices.slice(0, 2).map((v) => v.id)).toEqual(['marin', 'cedar'])
  })

  it('says a refused key where the key is, and falls back to the basic lists offline', async () => {
    setLang('pt')
    const refused = await openaiProvider.listOptions('bad', 'pt-BR', vi.fn(async () => json(401, { error: { code: 'invalid_api_key', message: 'Incorrect API key' } })))
    expect(refused.error).toContain('recusou a chave')
    expect(refused.listed.models).toBe(false)
    expect(refused.models[0]?.id).toBe('gpt-realtime-2.1-mini')
    const offline = await openaiProvider.listOptions('k', 'pt-BR', vi.fn(async () => {
      throw new Error('getaddrinfo ENOTFOUND')
    }))
    expect(offline.error).toBeUndefined()
    expect(offline.models).toEqual([{ id: 'gpt-realtime-2.1-mini' }, { id: 'gpt-realtime-2.1' }])
    expect(offline.listed.models).toBe(false)
    const empty = await openaiProvider.listOptions('k', 'pt-BR', vi.fn(async () => json(200, { data: [{ id: 'gpt-realtime-whisper' }] })))
    expect(empty.models).toEqual(offline.models)
    expect(empty.listed.models).toBe(false)
  })
})

describe('OpenAI and Gemini side by side in the settings', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('keeps each provider its key, model and voice when switching, and starts a call on the one picked', { timeout: 60_000 }, async () => {
    const core = await bootCore()
    const client = core.connect()
    const first = await client.call<RealtimeConfigView>('realtimeStatus')
    expect(first.providers.openai.contextPreset).toBe('compact')

    await client.call('realtimeConfigure', { enabled: true, provider: 'gemini', apiKey: 'gm-key', providerSettings: { model: 'gemini-live-1', voice: 'Kore' } })
    await client.call('realtimeConfigure', { provider: 'openai', apiKey: 'sk-openai-key', providerSettings: { model: 'gpt-realtime-2.1', voice: 'cedar' } })
    const both = await client.call<RealtimeConfigView>('realtimeStatus')
    expect(both.provider).toBe('openai')
    expect(both.keys).toEqual({ gemini: true, openai: true })
    expect(both.providers.gemini).toMatchObject({ model: 'gemini-live-1', voice: 'Kore' })
    expect(both.providers.openai).toMatchObject({ model: 'gpt-realtime-2.1', voice: 'cedar' })

    const asked: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      asked.push(`${String(url)} ${(init?.headers as Record<string, string>)?.Authorization ?? (init?.headers as Record<string, string>)?.['x-goog-api-key']}`)
      if (String(url).includes('openai.com')) return json(200, { value: 'ek_live' })
      return json(200, { name: 'auth_tokens/g', expireTime: '2027-01-01T00:00:00Z' })
    }))
    const grant = await client.call<RealtimeSessionGrant>('realtimeStart', {})
    expect(grant).toMatchObject({ transport: 'webrtc', provider: 'openai', clientSecret: 'ek_live', model: 'gpt-realtime-2.1', voice: 'cedar' })
    expect(asked).toEqual(['https://api.openai.com/v1/realtime/client_secrets Bearer sk-openai-key'])

    // Back to Gemini: nothing of either was lost.
    const back = await client.call<RealtimeConfigView>('realtimeConfigure', { provider: 'gemini' })
    expect(back.keys).toEqual({ gemini: true, openai: true })
    expect(back.providers.openai).toMatchObject({ model: 'gpt-realtime-2.1', voice: 'cedar' })
    const g = await client.call<RealtimeSessionGrant>('realtimeStart', {})
    expect(g).toMatchObject({ transport: 'websocket', provider: 'gemini', model: 'models/gemini-live-1', voice: 'Kore' })

    // The options are asked of OpenAI with its own key, and a key refused is said.
    vi.stubGlobal('fetch', vi.fn(async () => json(401, { error: { code: 'invalid_api_key', message: 'Incorrect API key' } })))
    const o = await client.call<RealtimeOptions>('realtimeOptions', { provider: 'openai' })
    expect(o.error).toBeTruthy()
  })
})
