/** Current demo date: always the real date in Moscow. */
export function demoToday(): string {
  const raw = process.env.DEMO_TODAY
  if (raw && raw !== 'auto' && /^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(new Date())
}
