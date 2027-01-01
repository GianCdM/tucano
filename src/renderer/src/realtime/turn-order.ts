// The provider sends transcription and playback independently. Keep the
// moment of capture or playback until the corresponding transcript is final.
type TurnStart = { at: number; id?: string }

export class VoiceTurnOrder {
  private stamp = 0
  private lastInputAt = 0
  private lastOutputAt = 0
  private inferredInputAt: number | undefined
  private inputs: TurnStart[] = []
  private outputs: TurnStart[] = []
  private earlyOutputs: Array<TurnStart & { write: (at: number) => void }> = []

  private next(at: number): number {
    this.stamp = Math.max(Math.round(at), this.stamp + 1)
    return this.stamp
  }

  private take<T extends TurnStart>(turns: T[], id?: string): T | undefined {
    const index = id ? turns.findIndex((t) => t.id === id) : 0
    return index < 0 ? undefined : turns.splice(index, 1)[0]
  }

  beginInput(at: number, id?: string): void {
    // Several mic pauses can belong to the same input. Once a reply starts,
    // new activity can be the next input even if the prior transcript is late.
    if (id ? this.inputs.some((t) => t.id === id) : (this.inputs.at(-1)?.at ?? 0) > this.lastOutputAt) return
    this.lastInputAt = this.next(at)
    this.inputs.push({ at: this.lastInputAt, id })
  }

  finishInput(at: number, id?: string): number {
    const started = this.take(this.inputs, id)?.at ?? this.inferredInputAt ?? this.next(at)
    this.inferredInputAt = undefined
    this.lastInputAt = Math.max(started, this.lastInputAt)
    return started
  }

  typedInput(at: number): number {
    this.lastInputAt = this.next(at)
    return this.lastInputAt
  }

  beginOutput(at: number, id?: string): void {
    if (this.lastOutputAt >= this.lastInputAt) {
      // A provider can answer despite no local speech marker, for example on
      // a very quiet mic. Leave room for that reply's late input transcript.
      this.inferredInputAt = this.next(at - 1)
    }
    this.lastOutputAt = this.next(at)
    const early = this.take(this.earlyOutputs, id)
    if (early) early.write(this.lastOutputAt)
    else this.outputs.push({ at: this.lastOutputAt, id })
  }

  finalOutput(at: number, write: (at: number) => void, id?: string): void {
    const playback = this.take(this.outputs, id)
    if (playback) write(playback.at)
    else this.earlyOutputs.push({ at, id, write })
  }

  finishOutput(): void {
    // A completed provider turn or call can have a transcript with no audible output.
    this.outputs = []
    for (const { at, write } of this.earlyOutputs.splice(0)) write(this.next(at))
  }
}
