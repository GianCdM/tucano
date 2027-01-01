import { describe, expect, it } from 'vitest'
import { VoiceTurnOrder } from '../src/renderer/src/realtime/turn-order'

describe('voice turn order', () => {
  it.each(['before', 'during', 'after'])('uses the mic and playback times when input finalizes %s the reply', (when) => {
    const order = new VoiceTurnOrder()
    const lines: Array<{ role: string; at: number }> = []
    const user = (): void => { lines.push({ role: 'user', at: order.finishInput(300) }) }
    const reply = (): void => order.finalOutput(250, (at) => lines.push({ role: 'assistant', at }))

    order.beginInput(100)
    if (when === 'before') user()
    order.beginOutput(200)
    if (when === 'during') user()
    reply()
    if (when === 'after') user()

    expect(lines.sort((a, b) => a.at - b.at)).toEqual([
      { role: 'user', at: 100 },
      { role: 'assistant', at: 200 }
    ])
  })

  it('uses playback for an early final, and keeps new speech after the reply it interrupts', () => {
    const order = new VoiceTurnOrder()
    const played: number[] = []
    order.beginInput(100)
    order.finalOutput(140, (at) => played.push(at))
    expect(played).toEqual([])
    order.beginOutput(150)
    order.beginInput(175)
    expect(order.finishInput(178)).toBe(100)
    expect(order.finishInput(195)).toBe(175)
    expect(played).toEqual([150])
  })

  it('matches identified transcripts that finalize in a different order after barge-in', () => {
    const order = new VoiceTurnOrder()
    const played: Array<[string, number]> = []
    order.beginInput(100, 'u1')
    order.beginOutput(150, 'r1')
    order.beginInput(200, 'u2')
    order.beginInput(220, 'u2')
    order.beginOutput(240, 'r2')
    order.finalOutput(260, (at) => played.push(['r2', at]), 'r2')
    order.finalOutput(261, (at) => played.push(['r1', at]), 'r1')
    expect(order.finishInput(270, 'u2')).toBe(200)
    expect(order.finishInput(271, 'u1')).toBe(100)
    expect(played).toEqual([['r2', 240], ['r1', 150]])
  })

  it('reserves a place before the reply when no speech start was reported', () => {
    const order = new VoiceTurnOrder()
    const played: number[] = []
    order.beginOutput(150)
    order.finalOutput(160, (at) => played.push(at))
    expect(order.finishInput(175)).toBe(149)
    expect(played).toEqual([150])
  })
})
