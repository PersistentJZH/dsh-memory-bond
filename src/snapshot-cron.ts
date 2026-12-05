const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
const weekdays = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']
const maxMonthDays = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
const minuteMs = 60_000

function invalid(): never { throw new Error('invalid_cron') }

function field(source: string, min: number, max: number, names?: string[]) {
  function number(token: string) {
    if (names?.includes(token)) return min + names.indexOf(token)
    if (!/^\d+$/.test(token)) invalid()
    const value = Number(token)
    if (value < min || value > max) invalid()
    return value
  }
  const values = new Set<number>()
  for (const part of source.split(',')) {
    const match = /^(\*|[A-Z]+|\d+)(?:-([A-Z]+|\d+))?(?:\/(\d+))?$/.exec(part)
    if (!match) invalid()
    const [, start, end, stride] = match
    const step = stride === undefined ? 1 : Number(stride)
    if (step < 1 || !Number.isSafeInteger(step) || (start === '*' && end !== undefined)) invalid()
    const first = start === '*' ? min : number(start)
    let last = first
    if (end !== undefined) last = number(end)
    else if (start === '*' || stride !== undefined) last = max
    // SUN names the last day as well in a range such as MON-SUN.
    if (names === weekdays && end === 'SUN' && first > 0) last = 7
    if (last < first) invalid()
    for (let value = first; value <= last; value += step) {
      values.add(names === weekdays && value === 7 ? 0 : value)
    }
  }
  return values
}

function parse(expression: string) {
  if (typeof expression !== 'string' || expression.length > 512 || /[\r\n]/.test(expression)) invalid()
  const parts = expression.trim().toUpperCase().split(/[ \t]+/)
  if (parts.length !== 5) invalid()
  const minute = field(parts[0], 0, 59)
  const hour = field(parts[1], 0, 23)
  const day = field(parts[2], 1, 31)
  const month = field(parts[3], 1, 12, months)
  const weekday = field(parts[4], 0, 7, weekdays)
  // Traditional cron treats two explicitly restricted day fields as alternatives.
  const eitherDay = !parts[2].startsWith('*') && !parts[4].startsWith('*')
  if (!eitherDay && ![...month].some(m => maxMonthDays[m - 1] >= Math.min(...day))) invalid()
  return { expression: parts.join(' '), minute, hour, day, month, weekday, eitherDay }
}

export function normalizeSnapshotCron(expression: string): string {
  return parse(expression).expression
}

function midnight(year: number, month: number, day: number) {
  const date = new Date(0)
  date.setHours(0, 0, 0, 0)
  date.setFullYear(year, month, day)
  return date
}

/** First actual minute strictly after afterMs, interpreted in the DSH host's local time zone. */
export function nextSnapshotCron(expression: string, afterMs: number): number {
  const cron = parse(expression)
  let cursor = new Date((Math.floor(afterMs / minuteMs) + 1) * minuteMs)
  // The Gregorian calendar, including weekdays and leap years, repeats every 400 years.
  const lastYear = cursor.getFullYear() + 400
  while (cursor.getFullYear() <= lastYear) {
    const year = cursor.getFullYear()
    const month = cursor.getMonth()
    const day = cursor.getDate()
    if (!cron.month.has(month + 1)) {
      cursor = midnight(year, month + 1, 1)
      continue
    }
    const matchesDate = cron.day.has(day)
    const matchesWeekday = cron.weekday.has(cursor.getDay())
    const tomorrow = midnight(year, month, day + 1)
    if (cron.eitherDay ? matchesDate || matchesWeekday : matchesDate && matchesWeekday) {
      // Walk real minutes only on eligible dates. A DST gap has no such minutes,
      // and both occurrences of a repeated local time have distinct timestamps.
      for (let at = cursor.getTime(); at < tomorrow.getTime(); at += minuteMs) {
        const local = new Date(at)
        if (cron.hour.has(local.getHours()) && cron.minute.has(local.getMinutes())) return at
      }
    }
    cursor = tomorrow
  }
  return invalid()
}
