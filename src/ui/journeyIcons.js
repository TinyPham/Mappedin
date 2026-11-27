// Repo-native decorative icons. Names are allowlisted; no caller text enters SVG.
const paths = new Map([
  ['airplane', '<path d="M22 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L14 19v-5.5Z"/>'],
  ['send', '<line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/>'],
  ['walking', '<circle cx="13" cy="4" r="2"/><path d="m10 22 2-7-3-4 2-4 4 1 2 4 4 1 M4 13l4-2 M8 22l-2-5 4-4 M12 15l5 3 1 4"/>'],
  ['locate', '<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2"/><path d="M12 2v3 M12 19v3 M2 12h3 M19 12h3"/>'],
  ['motorcycle', '<circle cx="5" cy="17" r="4"/><circle cx="19" cy="17" r="4"/><path d="m5 17 5-8 5 8 M5 17h10l3-10h-4 M8 9h5"/>'],
  ['car', '<path d="m5 8 1.5-4h11L19 8 M5 8h14l2 4v6H3v-6Z M3 14h18 M5 18v2 M19 18v2 M7 11h.01 M17 11h.01"/>'],
  ['footprints', '<path d="M4 16v-2.4C4 10.5 5.4 8 7 8s3 2.5 3 5.6V16Z M4 20a3 3 0 0 0 6 0 M14 8V5.6C14 2.5 15.4 1 17 1s3 1.5 3 4.6V8Z M14 12a3 3 0 0 0 6 0"/>'],
  ['map-pin', '<path d="M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="3"/>'],
  ['door-open', '<path d="M3 21h18 M5 21V3h10v18 M15 3l5 3v15 M9 12h.01"/>'],
  ['flag', '<path d="M4 22V3 M4 4c5-4 11 4 16 0v11c-5 4-11-4-16 0"/>'],
  ['layers', '<path d="m12 3 10 5-10 5L2 8Z M2 12l10 5 10-5 M2 16l10 5 10-5"/>'],
  ['route', '<circle cx="6" cy="5" r="3"/><circle cx="18" cy="19" r="3"/><path d="M9 5h8a4 4 0 0 1 0 8H7a3 3 0 0 0 0 6h8"/>'],
  ['play', '<path d="m8 4 12 8-12 8Z"/>'],
  ['plus', '<path d="M12 5v14 M5 12h14"/>'],
]);

/** Returns a decorative SVG string; provide accessible text on its control. */
export function journeyIcon(name) {
  const content = paths.get(name);
  if (!content) return '';
  return `<svg class="journey-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${name==='send'?2.5:1.75}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${content}</svg>`;
}
