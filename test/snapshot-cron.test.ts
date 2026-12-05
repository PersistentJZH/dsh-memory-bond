import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { nextSnapshotCron, normalizeSnapshotCron } from '../src/snapshot-cron.ts'

function useZone(t: TestContext, tz: string) {
  const previous = process.env.TZ
  process.env.TZ = tz
  t.after(() => {
    if (previous === undefined) delete process.env.TZ
    else process.env.TZ = previous
  })
}

function next(cron: string, after: string, expected: string) {
  assert.equal(new Date(nextSnapshotCron(cron, Date.parse(after))).toISOString(), new Date(expected).toISOString())
}

test('five fields support ranges, lists, steps and case-insensitive aliases', t => {
  useZone(t, 'UTC')
  const cron = '5,10-20/5  9-17/2\t* jan-mar,dec mon-fri'
  assert.equal(normalizeSnapshotCron(cron), '5,10-20/5 9-17/2 * JAN-MAR,DEC MON-FRI')
  next(cron, '2026-12-04T09:10:00Z', '2026-12-04T09:15:00Z')
  next(cron, '2026-12-04T09:20:59Z', '2026-12-04T11:05:00Z')
  next(cron, '2026-12-04T17:20:00Z', '2026-12-07T09:05:00Z')
  next(cron, '2026-04-01T00:00:00Z', '2026-12-01T09:05:00Z')
  next('*/20 * * * *', '2026-12-04T23:59:59.999Z', '2026-12-05T00:00:00Z')
  for (const sunday of ['SUN', '0', '7', 'mon-sun']) {
    next('0 0 * * ' + sunday, '2026-12-05T23:59:00Z', '2026-12-06T00:00:00Z')
  }
})

test('month length, leap centuries and alternative weekday conditions', t => {
  useZone(t, 'UTC')
  next('0 0 29 feb *', '2096-02-29T00:00:00Z', '2104-02-29T00:00:00Z')
  next('0 0 31 * *', '2026-03-31T00:00:00Z', '2026-05-31T00:00:00Z')
  next('0 0 1 * MON', '2026-11-30T00:00:00Z', '2026-12-01T00:00:00Z')
  next('0 0 31 feb MON', '2026-02-01T00:00:00Z', '2026-02-02T00:00:00Z')
  next('0 0 */2 * MON', '2026-12-01T00:00:00Z', '2026-12-07T00:00:00Z')
  next('0 0 */2 * MON', '2026-12-07T00:00:00Z', '2026-12-21T00:00:00Z')
})

test('invalid and unreachable expressions are declined by both public functions', () => {
  for (const cron of ['', '@daily', '* * * *', '0 * * * * *', '60 * * * *', '0 24 * * *', '0 0 0 * *',
    '0 0 * 0 *', '0 0 * * 8', '0 0 31 FEB *', '0 0 30 FEB *', '0 0 31 APR *', '0 0 31 FEB */2',
    '*/0 * * * *', '1,,3 * * * *', '9-3 * * * *', '3.5 * * * *', '0 0 L * *', '0 0 * * MON#1',
    '0 0 * * FUNDAY', '0 0 * Q4 *', '*-5 * * * *', '* * * * *\necho', '0'.repeat(513) + ' * * * *']) {
    assert.throws(() => normalizeSnapshotCron(cron), { message: 'invalid_cron' }, cron)
    assert.throws(() => nextSnapshotCron(cron, Date.now()), { message: 'invalid_cron' }, cron)
  }
  assert.throws(() => nextSnapshotCron('* * * * *', NaN), { message: 'invalid_cron' })
})

test('spring skips the missing hour and autumn matches both real minutes in a fold', t => {
  useZone(t, 'America/New_York')
  next('30 2 * * *', '2026-03-08T04:59:00Z', '2026-03-09T06:30:00Z')
  next('30 1 * * *', '2026-11-01T04:59:00Z', '2026-11-01T05:30:00Z')
  next('30 1 * * *', '2026-11-01T05:30:00Z', '2026-11-01T06:30:00Z')
  next('30 1 * * *', '2026-11-01T06:30:00Z', '2026-11-02T06:30:00Z')
})

test('non-hour timezone offsets and half-hour DST transitions use actual instants', t => {
  useZone(t, 'Australia/Lord_Howe')
  next('45 1 * * *', '2026-04-04T14:45:00Z', '2026-04-04T15:15:00Z')
  next('15 2 * * *', '2026-10-03T14:00:00Z', '2026-10-04T15:15:00Z')
})
