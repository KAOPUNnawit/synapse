/** The text a screen shows for a failure. A rejection with no message (WebKit's IndexedDB rejects with null) still says what failed. */
export const errorText = (e: unknown, what: string): string =>
  (e instanceof Error && e.message) || (typeof e === 'string' && e) || `${what} failed, and the browser gave no reason. Try again; if it fails again, try another browser.`;
