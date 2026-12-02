export function prettyMeetingTitle(title: string): string {
  const clean = String(title ?? '').replace(/\s+/g, ' ').trim()
  if (!clean) return 'Встреча в Dion'
  // Recorder/Dion generates technical room names like oxana-bazarova-mx49mgfl4m9z.
  if (/^[a-z0-9-]+-mx[a-z0-9]+$/i.test(clean) || /^oxana-bazarova-/i.test(clean)) return 'Встреча в Dion'
  if (/^[a-z0-9]{18,}$/i.test(clean)) return 'Встреча в Dion'
  return clean
}
