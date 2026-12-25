import { TournamentRegistrationStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

/** Accounts of everyone playing in a tournament or waiting to be accepted. */
export async function tournamentParticipantIds(
  prisma: PrismaService,
  tournamentId: string
): Promise<string[]> {
  const [players, applicants] = await Promise.all([
    prisma.tournamentPlayer.findMany({
      where: { tournamentId, userId: { not: null } },
      select: { userId: true },
    }),
    prisma.tournamentRegistrationRequest.findMany({
      where: { tournamentId, status: TournamentRegistrationStatus.PENDING },
      select: { userId: true },
    }),
  ]);
  return distinctIds([...players, ...applicants].map((row) => row.userId));
}

/** The host and every manager of a tournament. */
export async function tournamentOrganizerIds(
  prisma: PrismaService,
  tournamentId: string
): Promise<string[]> {
  const tournament = await prisma.tournament.findUnique({
    where: { id: tournamentId },
    select: { hostId: true, managers: { select: { userId: true } } },
  });
  if (!tournament) return [];
  return distinctIds([
    tournament.hostId,
    ...tournament.managers.map((manager) => manager.userId),
  ]);
}

export function distinctIds(ids: Array<string | null | undefined>): string[] {
  return [...new Set(ids.filter((id): id is string => !!id))];
}
