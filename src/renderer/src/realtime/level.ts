// Web Audio meters provide time-domain amplitudes, not normalized volume.
export function rmsOf(meter: AnalyserNode | null): number {
  if (!meter) return 0
  const samples = new Float32Array(meter.fftSize)
  meter.getFloatTimeDomainData(samples)
  let sum = 0
  for (const sample of samples) sum += sample * sample
  return Math.sqrt(sum / (samples.length || 1))
}

export function smoothVoiceLevel(previous: number, sample: number, elapsedMs: number): number {
  const timeConstant = sample > previous ? 50 : 350
  const level = sample + (previous - sample) * Math.exp(-elapsedMs / timeConstant)
  return level < 0.008 ? 0 : level
}
