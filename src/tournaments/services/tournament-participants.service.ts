import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  CreateTournamentPlayerDto,
  BulkTournamentPlayersDto,
  UpdateTournamentPlayerDto,
} from '../dto/create-tournament-player.dto';
import { SaveTournamentPairDto } from '../dto/tournament-pair.dto';
import { TournamentAccessService } from '../../common/tournament-access/tournament-access.service';
import { TournamentPeopleNotifierService } from './tournament-people-notifier.service';
import { TournamentCommonService } from './tournament-common.service';
import { validateBulkTournamentPlayerRows } from '../utils/tournament-player-import.util';
import { CategoryType } from '@prisma/client';

/** Tournament players and pairs, including bulk player import. */
@Injectable()
export class TournamentParticipantsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TournamentAccessService,
    private readonly common: TournamentCommonService,
    private readonly peopleNotifier: TournamentPeopleNotifierService
  ) {}

  async getPlayers(tournamentId: string) {
    return this.prisma.tournamentPlayer.findMany({
      where: { tournamentId },
      orderBy: { createdAt: 'desc' },
      include: {
        user: { select: { id: true, name: true, image: true } },
        _count: { select: { registrations: true, pairMembers: true } },
      },
    });
  }

  async createPlayer(
    tournamentId: string,
    dto: CreateTournamentPlayerDto,
    userId: string,
    role?: string
  ) {
    const tournament = await this.prisma.tournament.findUnique({
      where: { id: tournamentId },
    });
    if (!tournament) throw new NotFoundException('Tournament not found');
    await this.access.assertManageAccess({
      tournamentId,
      hostId: tournament.hostId,
      userId,
      role,
      scope: 'PARTICIPANTS',
    });

    if (!dto.name || dto.name.trim() === '') {
      throw new BadRequestException('Player name is required');
    }

    const player = await this.prisma.tournamentPlayer.create({
      data: {
        tournamentId,
        name: dto.name,
        code: dto.code,
        email: dto.email,
        phone: dto.phone,
        gender: dto.gender,
        level: dto.level,
        levelDescription: dto.levelDescription,
        userId: dto.userId,
      },
    });
    if (dto.userId) {
      void this.peopleNotifier.playerAdded(tournamentId, dto.userId, userId);
    }
    return player;
  }

  async previewBulkPlayers(
    tournamentId: string,
    dto: BulkTournamentPlayersDto,
    userId: string,
    role?: string
  ) {
    await this.common.assertTournamentOwnership(
      tournamentId,
      userId,
      role,
      'PARTICIPANTS'
    );
    const existingPlayers = await this.prisma.tournamentPlayer.findMany({
      where: { tournamentId },
      select: { code: true, name: true },
    });

    return validateBulkTournamentPlayerRows(dto.rows, existingPlayers);
  }

  async createBulkPlayers(
    tournamentId: string,
    dto: BulkTournamentPlayersDto,
    userId: string,
    role?: string
  ) {
    await this.common.assertTournamentOwnership(
      tournamentId,
      userId,
      role,
      'PARTICIPANTS'
    );
    const existingPlayers = await this.prisma.tournamentPlayer.findMany({
      where: { tournamentId },
      select: { code: true, name: true },
    });
    const validation = validateBulkTournamentPlayerRows(
      dto.rows,
      existingPlayers
    );

    if (!validation.canCreate) {
      throw new BadRequestException({
        message: 'Bulk import contains invalid rows',
        ...validation,
      });
    }

    const createdPlayers = await this.prisma.$transaction(
      validation.rows.map((row) =>
        this.prisma.tournamentPlayer.create({
          data: {
            tournamentId,
            code: row.code,
            name: row.name,
            gender: row.gender,
            phone: row.phone,
          },
        })
      )
    );

    return {
      count: createdPlayers.length,
      players: createdPlayers,
    };
  }

  async getPlayer(id: string) {
    const player = await this.prisma.tournamentPlayer.findUnique({
      where: { id },
    });
    if (!player) throw new NotFoundException('Player not found');
    return player;
  }

  async getPlayerMatches(id: string) {
    return this.prisma.categoryMatch.findMany({
      where: {
        participants: {
          some: {
            categoryRegistration: {
              OR: [
                { player: { id } },
                { pair: { members: { some: { playerId: id } } } },
              ],
            },
          },
        },
      },
      include: {
        category: true,
        court: true,
        participants: {
          include: {
            categoryRegistration: {
              include: {
                player: true,
                pair: {
                  include: {
                    members: {
                      include: { player: true },
                      orderBy: { position: 'asc' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
  }

  async updatePlayer(
    id: string,
    dto: UpdateTournamentPlayerDto,
    userId: string,
    role?: string
  ) {
    const player = await this.getPlayer(id);
    const tournament = await this.prisma.tournament.findUnique({
      where: { id: player.tournamentId },
    });
    if (!tournament) throw new NotFoundException('Tournament not found');
    await this.access.assertManageAccess({
      tournamentId: player.tournamentId,
      hostId: tournament.hostId,
      userId,
      role,
      scope: 'PARTICIPANTS',
    });

    const updated = await this.prisma.tournamentPlayer.update({
      where: { id },
      data: dto,
    });
    // A name typed in earlier is now linked to an account.
    if (dto.userId && dto.userId !== player.userId) {
      void this.peopleNotifier.playerAdded(
        player.tournamentId,
        dto.userId,
        userId
      );
    }
    return updated;
  }

  async deletePlayer(id: string, userId: string, role?: string) {
    const player = await this.getPlayer(id);
    const tournament = await this.prisma.tournament.findUnique({
      where: { id: player.tournamentId },
    });
    if (!tournament) throw new NotFoundException('Tournament not found');
    await this.access.assertManageAccess({
      tournamentId: player.tournamentId,
      hostId: tournament.hostId,
      userId,
      role,
      scope: 'PARTICIPANTS',
    });

    await this.prisma.tournamentPlayer.delete({ where: { id } });
    return { message: 'Player deleted successfully' };
  }

  private async validatePairPlayers(tournamentId: string, playerIds: string[]) {
    const players = await this.prisma.tournamentPlayer.findMany({
      where: { id: { in: playerIds }, tournamentId },
    });
    if (players.length !== playerIds.length) {
      throw new BadRequestException(
        'All pair members must belong to this tournament'
      );
    }
  }

  async getPairs(tournamentId: string) {
    return this.prisma.tournamentPair.findMany({
      where: { tournamentId },
      include: {
        members: {
          include: { player: true },
          orderBy: { position: 'asc' },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async createPair(
    tournamentId: string,
    dto: SaveTournamentPairDto,
    userId: string,
    role?: string
  ) {
    await this.common.assertTournamentOwnership(
      tournamentId,
      userId,
      role,
      'PARTICIPANTS'
    );
    await this.validatePairPlayers(tournamentId, dto.playerIds);
    return this.prisma.tournamentPair.create({
      data: {
        tournamentId,
        name: dto.name,
        type: dto.type as CategoryType | undefined,
        notes: dto.notes,
        members: {
          create: dto.playerIds.map((playerId, index) => ({
            playerId,
            position: index + 1,
          })),
        },
      },
      include: {
        members: {
          include: { player: true },
          orderBy: { position: 'asc' },
        },
      },
    });
  }

  async getPair(id: string) {
    const pair = await this.prisma.tournamentPair.findUnique({
      where: { id },
      include: {
        members: {
          include: { player: true },
          orderBy: { position: 'asc' },
        },
      },
    });
    if (!pair) throw new NotFoundException('Pair not found');
    return pair;
  }

  async updatePair(
    id: string,
    dto: SaveTournamentPairDto,
    userId: string,
    role?: string
  ) {
    const pair = await this.getPair(id);
    await this.common.assertTournamentOwnership(
      pair.tournamentId,
      userId,
      role,
      'PARTICIPANTS'
    );
    await this.validatePairPlayers(pair.tournamentId, dto.playerIds);
    return this.prisma.$transaction(async (tx) => {
      await tx.tournamentPairMember.deleteMany({ where: { pairId: id } });
      return tx.tournamentPair.update({
        where: { id },
        data: {
          name: dto.name,
          type: dto.type as CategoryType | undefined,
          notes: dto.notes,
          members: {
            create: dto.playerIds.map((playerId, index) => ({
              playerId,
              position: index + 1,
            })),
          },
        },
        include: {
          members: {
            include: { player: true },
            orderBy: { position: 'asc' },
          },
        },
      });
    });
  }

  async deletePair(id: string, userId: string, role?: string) {
    const pair = await this.getPair(id);
    await this.common.assertTournamentOwnership(
      pair.tournamentId,
      userId,
      role,
      'PARTICIPANTS'
    );
    await this.prisma.tournamentPair.delete({ where: { id } });
    return { message: 'Pair deleted successfully' };
  }

  async getPairMatches(id: string) {
    await this.getPair(id);
    return this.prisma.categoryMatch.findMany({
      where: {
        participants: {
          some: { categoryRegistration: { tournamentPairId: id } },
        },
      },
      include: {
        category: true,
        court: true,
        participants: {
          include: {
            categoryRegistration: {
              include: {
                player: true,
                pair: {
                  include: {
                    members: {
                      include: { player: true },
                      orderBy: { position: 'asc' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
  }
}
