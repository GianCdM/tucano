import { locale } from './lang'

export const VOICE_CLOCK_TOOL = 'get_local_time'

export function voiceLocalTime(timeZone: string, now = new Date()): { local: string; timeZone: string } {
  const format = (zone: string): Intl.DateTimeFormat => new Intl.DateTimeFormat(locale(), {
    timeZone: zone, dateStyle: 'long', timeStyle: 'medium', hourCycle: 'h23'
  })
  let formatter: Intl.DateTimeFormat
  try {
    formatter = format(timeZone.length <= 100 ? timeZone : 'UTC')
  } catch {
    formatter = format('UTC')
  }
  return { local: formatter.format(now), timeZone: formatter.resolvedOptions().timeZone }
}
