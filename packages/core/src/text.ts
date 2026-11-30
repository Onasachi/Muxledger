/**
 * The beginning of a text that comes from somewhere else, as Postgres can store it, also in JSON:
 * without zeros, and without half a character at the end.
 */
export const cut = (text: string, most = 500): string =>
  text.replaceAll('\0', '').slice(0, most).toWellFormed();
