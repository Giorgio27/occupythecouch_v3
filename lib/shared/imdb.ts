const IMDB_ID_PATTERN = /^tt\d+$/;

/** True when the value is an IMDb title id such as "tt0055852". */
export function isImdbId(value: unknown): value is string {
  return typeof value === "string" && IMDB_ID_PATTERN.test(value);
}
