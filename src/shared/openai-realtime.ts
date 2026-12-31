// What an OpenAI Realtime error means to the person, in the core (minting a session, listing models) and in
// the window (opening the call, and errors during it). The three a person can act on are said plainly: a key
// refused, an account out of credit, a model this key can't use. The rest in OpenAI's words.
import { L } from './lang'

export interface OpenAiErrorBody {
  message?: string
  type?: string
  code?: string | null
}

export type OpenAiProblemKind = 'key' | 'credit' | 'model' | 'other'

export function openaiProblem(status: number | undefined, err: OpenAiErrorBody | undefined, model: string): { kind: OpenAiProblemKind; message: string } {
  const detail = err?.message?.trim() || ''
  const code = err?.code ?? ''
  const type = err?.type ?? ''
  if (code === 'invalid_api_key' || status === 401) return { kind: 'key', message: L('shared.realtime.openaiKeyInvalid') }
  if (code === 'insufficient_quota' || type === 'insufficient_quota' || /billing|quota|credit/i.test(code)) return { kind: 'credit', message: L('shared.realtime.openaiNoCredit') }
  if (code === 'model_not_found' || (/\bmodel\b/i.test(detail) && /not exist|not found|not supported|does not have access|do not have access/i.test(detail)))
    return { kind: 'model', message: L('shared.realtime.openaiModelUnavailable', { model, detail: detail || code }) }
  if (detail) return { kind: 'other', message: L('shared.realtime.openaiFailedDetail', { detail }) }
  return { kind: 'other', message: L('shared.realtime.openaiFailed', { status: String(status ?? '') }) }
}

// The error in a response body: { error: { message, type, code } }.
export async function openaiErrorOf(res: Response): Promise<OpenAiErrorBody | undefined> {
  const data = (await res.json().catch(() => ({}))) as { error?: OpenAiErrorBody }
  return data.error && typeof data.error === 'object' ? data.error : undefined
}
