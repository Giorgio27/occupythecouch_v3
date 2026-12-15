import { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { tmdbFindAndDetails, omdbEnrichMovie } from "@/lib/server/external";
import { isImdbId } from "@/lib/shared/imdb";

type MovieKind = "feature" | "TV movie" | "TV episode";
type MovieInput = Record<string, unknown> & { id: string };

const MOVIE_KINDS: readonly MovieKind[] = ["feature", "TV movie", "TV episode"];

/** Error code thrown when a proposal edit carries a movie that can't be resolved. */
export const INVALID_PROPOSAL_MOVIES = "INVALID_PROPOSAL_MOVIES";

function invalidMovies(reason: string): Error & { code: string } {
  return Object.assign(new Error(`Invalid proposal movies: ${reason}`), {
    code: INVALID_PROPOSAL_MOVIES,
  });
}

function isMovieInput(value: unknown): value is MovieInput {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string"
  );
}

/** Creates a Movie from an IMDb search pick, enriched with TMDB and OMDB data. */
async function createMovieFromImdb(m: MovieInput, title: string): Promise<string> {
  const kind = MOVIE_KINDS.find((k) => k === m.q) ?? "feature";
  const [tmdb, omdb] = await Promise.all([
    tmdbFindAndDetails(m.id, kind),
    omdbEnrichMovie(m.id),
  ]);
  const images = Array.isArray(m.i) ? m.i : [];
  const created = await prisma.movie.create({
    data: {
      imdbId: m.id,
      title,
      actors: typeof m.s === "string" ? m.s : Prisma.DbNull,
      year: typeof m.y === "number" ? m.y : null,
      image: typeof images[0] === "string" ? images[0] : null,
      imageMedium: typeof images[1] === "string" ? images[1] : null,
      originalLanguage: tmdb.original_language ?? null,
      overview: tmdb.overview ?? null,
      poster: tmdb.poster ?? null,
      budget: tmdb.budget ?? null,
      genres: tmdb.genres ?? Prisma.DbNull,
      homepage: tmdb.homepage ?? null,
      productionCompanies: tmdb.production_companies ?? Prisma.DbNull,
      productionCountries: tmdb.production_countries ?? Prisma.DbNull,
      revenue: tmdb.revenue ?? null,
      runtime: tmdb.runtime ?? null,
      spokenLanguages: tmdb.spoken_languages ?? Prisma.DbNull,
      tagline: tmdb.tagline ?? null,
      director: tmdb.director ?? null,
      releaseDate: tmdb.release_date ? new Date(tmdb.release_date) : null,
      tmdbId: tmdb.tmdb_id ?? null,
      voteAverage: tmdb.vote_average ?? null,
      popularity: tmdb.popularity ?? null,
      imdbRating: omdb.imdb_rating ?? null,
      tomatometer: omdb.tomatometer ?? null,
      metascore: omdb.metascore ?? null,
    },
    select: { id: true },
  });
  return created.id;
}

/**
 * Turns the movies of an admin proposal edit into Movie ids, in order.
 * Movies already in the proposal come with their internal Movie id, movies
 * picked from the IMDb search with their IMDb id (created when new).
 * Everything is checked before any write: one movie that can't be resolved
 * throws INVALID_PROPOSAL_MOVIES and nothing is created.
 */
export async function resolveProposalMovieIds(inputs: unknown[]): Promise<string[]> {
  if (inputs.length === 0) throw invalidMovies("no movies");
  if (!inputs.every(isMovieInput)) throw invalidMovies("movie without id");

  const internalIds = inputs.filter((m) => !isImdbId(m.id)).map((m) => m.id);
  const imdbIds = inputs.filter((m) => isImdbId(m.id)).map((m) => m.id);
  const [byId, byImdbId] = await Promise.all([
    prisma.movie.findMany({ where: { id: { in: internalIds } }, select: { id: true } }),
    prisma.movie.findMany({
      where: { imdbId: { in: imdbIds } },
      select: { id: true, imdbId: true },
    }),
  ]);
  const known = new Set(byId.map((m) => m.id));
  const idByImdbId = new Map(byImdbId.map((m) => [m.imdbId, m.id]));

  const unknownId = internalIds.find((id) => !known.has(id));
  if (unknownId) throw invalidMovies(`unknown movie ${unknownId}`);
  const toCreate = inputs.filter((m) => isImdbId(m.id) && !idByImdbId.has(m.id));
  const untitled = toCreate.find((m) => typeof m.l !== "string" || !m.l);
  if (untitled) throw invalidMovies(`IMDb pick ${untitled.id} without title`);

  for (const m of toCreate) {
    if (idByImdbId.has(m.id)) continue;
    idByImdbId.set(m.id, await createMovieFromImdb(m, String(m.l)));
  }

  const ids = inputs.map((m) => (isImdbId(m.id) ? idByImdbId.get(m.id) : m.id));
  return Array.from(new Set(ids.filter((id): id is string => Boolean(id))));
}
