/**
 * Fix the movies duplicated by the admin "edit proposal" bug.
 *
 * Saving an edited proposal from the admin page re-created every movie of the
 * proposal as a new Movie whose imdbId is the original movie's internal id
 * (and with no TMDB/OMDB data). This script finds those duplicates (imdbId that
 * is not an IMDb id but another Movie's id, following chains of re-edits) and:
 *   1. moves their ProposalMovie links to the original movie
 *   2. rewrites ProposalVote.movieSelection to point at the original movie
 *   3. moves Proposal.winnerId to the original movie
 *   4. deletes the duplicate, only if nothing references it any more
 * A duplicate with MovieVote or MovieRoundRanking rows is left alone and reported.
 *
 * Idempotent: once fixed there are no duplicates left, a second run does nothing.
 *
 * Run:
 *   npm run db:fix_duplicate_movies                  (dry run, writes nothing)
 *   DRY_RUN=false npm run db:fix_duplicate_movies
 */

import { PrismaClient, Prisma } from "@prisma/client";

const prisma = new PrismaClient();
const DRY_RUN = process.env.DRY_RUN !== "false";
const IMDB_ID_PATTERN = /^tt\d+$/;

type Selection = Record<string, string[]>;
type MovieRow = { id: string; title: string; imdbId: string | null };

/** Follows imdbId → Movie.id until a movie with a real IMDb id; null if it never gets there. */
function resolveOriginal(
  movie: MovieRow,
  byId: Map<string, MovieRow>,
): MovieRow | null {
  const seen = new Set<string>();
  let current = movie;
  while (!IMDB_ID_PATTERN.test(current.imdbId ?? "")) {
    if (seen.has(current.id)) return null;
    seen.add(current.id);
    const next = current.imdbId ? byId.get(current.imdbId) : undefined;
    if (!next) return null;
    current = next;
  }
  return current;
}

/** True when the vote JSON has the expected { rank: movieId[] } shape. */
function isSelection(value: unknown): value is Selection {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  return Object.values(value).every(
    (ids) => Array.isArray(ids) && ids.every((id) => typeof id === "string"),
  );
}

/** Replaces duplicate ids with the original ones; null when nothing changes. */
function remapSelection(
  selection: Selection,
  originalOf: Map<string, string>,
): Selection | null {
  let changed = false;
  const remapped: Selection = {};
  for (const [rank, ids] of Object.entries(selection)) {
    const mapped = ids.map((id) => {
      const original = originalOf.get(id);
      if (original) changed = true;
      return original ?? id;
    });
    remapped[rank] = Array.from(new Set(mapped));
  }
  return changed ? remapped : null;
}

async function main(): Promise<void> {
  console.info(
    `Fix duplicate proposal movies: ${DRY_RUN ? "DRY RUN (no writes)" : "⚠️  LIVE, writing to the DB"}\n`,
  );

  const movies = await prisma.movie.findMany({
    select: {
      id: true,
      title: true,
      imdbId: true,
      _count: { select: { movieVotes: true, movieRoundRankings: true } },
    },
  });
  const byId = new Map<string, MovieRow>(movies.map((m) => [m.id, m]));

  const originalOf = new Map<string, string>();
  for (const movie of movies) {
    if (IMDB_ID_PATTERN.test(movie.imdbId ?? "")) continue;
    const original = resolveOriginal(movie, byId);
    const label = `"${movie.title}" ${movie.id} (imdbId ${movie.imdbId})`;
    if (!original) {
      console.error(`SKIP ${label}: no original movie found, fix by hand`);
      continue;
    }
    if (movie._count.movieVotes > 0 || movie._count.movieRoundRankings > 0) {
      console.error(
        `SKIP ${label}: has ${movie._count.movieVotes} MovieVote / ${movie._count.movieRoundRankings} MovieRoundRanking, fix by hand`,
      );
      continue;
    }
    console.info(`DUPLICATE ${label} → original ${original.id} (${original.imdbId})`);
    originalOf.set(movie.id, original.id);
  }

  const duplicateIds = Array.from(originalOf.keys());
  if (duplicateIds.length === 0) {
    console.info("\nNo duplicates to fix.");
    return;
  }

  const [links, winners] = await Promise.all([
    prisma.proposalMovie.findMany({ where: { movieId: { in: duplicateIds } } }),
    prisma.proposal.findMany({
      where: { winnerId: { in: duplicateIds } },
      select: { id: true, winnerId: true },
    }),
  ]);
  const proposalIds = Array.from(new Set(links.map((l) => l.proposalId)));
  const votes = await prisma.proposalVote.findMany({
    where: { proposalId: { in: proposalIds } },
    select: { id: true, movieSelection: true },
  });

  const newLinks = links.map((l) => ({
    proposalId: l.proposalId,
    movieId: originalOf.get(l.movieId) ?? l.movieId,
  }));
  const voteUpdates: { id: string; selection: Selection }[] = [];
  for (const vote of votes) {
    if (!isSelection(vote.movieSelection)) {
      console.error(`SKIP vote ${vote.id}: unexpected movieSelection shape`);
      continue;
    }
    const remapped = remapSelection(vote.movieSelection, originalOf);
    if (remapped) voteUpdates.push({ id: vote.id, selection: remapped });
  }

  console.info(`\nProposals touched: ${proposalIds.join(", ")}`);
  for (const l of newLinks) console.info(`  link ${l.proposalId} → movie ${l.movieId}`);
  console.info(`ProposalMovie links to move: ${links.length}`);
  console.info(`ProposalVote selections to rewrite: ${voteUpdates.length}`);
  for (const v of voteUpdates) console.info(`  vote ${v.id} → ${JSON.stringify(v.selection)}`);
  console.info(`Proposal winners to move: ${winners.length}`);
  console.info(`Duplicate movies to delete: ${duplicateIds.length}`);

  if (DRY_RUN) {
    console.info("\nDry run: nothing written. Re-run with DRY_RUN=false to apply.");
    return;
  }

  const operations: Prisma.PrismaPromise<unknown>[] = [
    prisma.proposalMovie.createMany({ data: newLinks, skipDuplicates: true }),
    prisma.proposalMovie.deleteMany({ where: { movieId: { in: duplicateIds } } }),
    ...voteUpdates.map((v) =>
      prisma.proposalVote.update({
        where: { id: v.id },
        data: { movieSelection: v.selection },
      }),
    ),
    ...winners.map((p) =>
      prisma.proposal.update({
        where: { id: p.id },
        data: { winnerId: originalOf.get(p.winnerId ?? "") },
      }),
    ),
    // Guarded: deletes only duplicates nothing points to any more.
    prisma.movie.deleteMany({
      where: {
        id: { in: duplicateIds },
        proposalMovies: { none: {} },
        winningProposals: { none: {} },
        movieVotes: { none: {} },
        movieRoundRankings: { none: {} },
      },
    }),
  ];
  await prisma.$transaction(operations);

  const remaining = await prisma.movie.count({ where: { id: { in: duplicateIds } } });
  console.info(
    `\nDone. Duplicate movies deleted: ${duplicateIds.length - remaining}/${duplicateIds.length}`,
  );
}

main()
  .catch((error: unknown) => {
    console.error("Fix failed, nothing was written (single transaction):", error);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
