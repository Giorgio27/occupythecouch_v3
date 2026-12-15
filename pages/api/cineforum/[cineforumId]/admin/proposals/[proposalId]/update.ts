import type { NextApiRequest, NextApiResponse } from "next";
import { getServerSession } from "next-auth";
import { authOptions } from "@/pages/api/auth/[...nextauth]";
import prisma from "@/lib/prisma";
import { Prisma } from "@prisma/client";
import {
  INVALID_PROPOSAL_MOVIES,
  resolveProposalMovieIds,
} from "@/lib/server/proposals/resolve-movies";

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const session = await getServerSession(req, res, authOptions);
  if (!session?.user) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  if (req.method !== "PATCH") {
    res.setHeader("Allow", ["PATCH"]);
    return res.status(405).end();
  }

  const { cineforumId, proposalId } = req.query;
  const { show_results, date, movies } = req.body;

  if (!cineforumId || typeof cineforumId !== "string") {
    return res.status(400).json({ error: "cineforumId is required" });
  }

  if (!proposalId || typeof proposalId !== "string") {
    return res.status(400).json({ error: "proposalId is required" });
  }

  // Check if current user is admin or owner of this cineforum
  const currentUserMembership = await prisma.membership.findUnique({
    where: {
      userId_cineforumId: {
        userId: (session.user as any).id,
        cineforumId,
      },
    },
  });

  if (
    !currentUserMembership ||
    !["ADMIN", "OWNER"].includes(currentUserMembership.role)
  ) {
    return res.status(403).json({
      error: "You must be an admin or owner to update proposals",
    });
  }

  try {
    // Verify the proposal exists and belongs to the cineforum
    const existingProposal = await prisma.proposal.findUnique({
      where: {
        id: proposalId,
        cineforumId,
      },
      include: {
        movies: {
          include: { movie: true },
        },
        ownerUser: true,
        ownerTeam: true,
        winner: true,
      },
    });

    if (!existingProposal) {
      return res.status(404).json({ error: "Proposal not found" });
    }

    // Prepare update data
    const updateData: Prisma.ProposalUpdateInput = {};

    if (show_results !== undefined) {
      updateData.showResults = show_results;
    }

    if (date !== undefined) {
      updateData.date = date ? new Date(date) : null;
    }

    if (movies !== undefined) {
      // Every movie is resolved before any write: one invalid movie rejects the
      // whole edit. The links are swapped in the same nested write as the
      // update, so the proposal is never left with movies missing.
      const movieIds = await resolveProposalMovieIds(
        Array.isArray(movies) ? movies : [],
      );
      updateData.movies = {
        deleteMany: {},
        createMany: { data: movieIds.map((movieId) => ({ movieId })) },
      };
    }

    // Update the proposal
    const updatedProposal = await prisma.proposal.update({
      where: { id: proposalId },
      data: updateData,
      include: {
        movies: {
          include: { movie: true },
        },
        ownerUser: true,
        ownerTeam: true,
        winner: true,
        round: true,
        votes: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
      },
    });

    // Transform proposal to match DTO
    const serializedProposal = {
      id: updatedProposal.id,
      date: updatedProposal.date?.toISOString() || null,
      title: updatedProposal.title,
      description: updatedProposal.description,
      closed: updatedProposal.closed,
      show_results: updatedProposal.showResults,
      round: updatedProposal.round?.name || null,
      roundId: updatedProposal.roundId,
      roundClosed: updatedProposal.round?.closed || false,
      winner: updatedProposal.winner
        ? {
            id: updatedProposal.winner.id,
            title: updatedProposal.winner.title,
            year: updatedProposal.winner.year,
            image: updatedProposal.winner.image,
          }
        : null,
      owner: updatedProposal.ownerUserId
        ? {
            id: updatedProposal.ownerUserId,
            type: "User" as const,
            name: updatedProposal.ownerUser?.name || null,
          }
        : {
            id: updatedProposal.ownerTeamId!,
            type: "Team" as const,
            name: updatedProposal.ownerTeam?.name || null,
          },
      movies: updatedProposal.movies.map((pm) => ({
        id: pm.movie.id,
        title: pm.movie.title,
        year: pm.movie.year,
        image: pm.movie.image,
        imageMedium: pm.movie.imageMedium,
      })),
      votes: updatedProposal.votes.map((v) => ({
        id: v.id,
        user: {
          id: v.user.id,
          name: v.user.name,
        },
        movie_selection: v.movieSelection as Record<string, string[]>,
      })),
      created_at: updatedProposal.createdAt.toISOString(),
      missing_users: [],
      no_votes_left: false,
    };

    return res.status(200).json(serializedProposal);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === INVALID_PROPOSAL_MOVIES
    ) {
      return res.status(400).json({ error: "Invalid proposal movies" });
    }
    console.error("Update proposal error", error);
    return res.status(500).json({ error: "Internal server error" });
  }
}
