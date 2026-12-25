import { Injectable, Logger } from '@nestjs/common';
import {
  ClubOperationalStatus,
  MemberStatus,
  NotificationType,
} from '@prisma/client';
import { NotificationsService } from '../../notifications/notifications.service';
import { storedPushText } from '../../notifications/push-localization';
import { PrismaService } from '../../prisma/prisma.service';

interface ClubRef {
  id: string;
  name: string;
  hostId: string;
}

type ClubAction =
  | 'club_member_added'
  | 'club_leader_assigned'
  | 'club_paused'
  | 'club_dissolved'
  | 'club_deleted';

/** Reopening is not here: nobody has to change their plans for it. */
const STATUS_ACTIONS: Partial<Record<ClubOperationalStatus, ClubAction>> = {
  INACTIVE: 'club_paused',
  DISSOLVED: 'club_dissolved',
};

/**
 * Tells members what others did to their club or to their place in it. Best
 * effort: a failed notification never fails the action behind it.
 */
@Injectable()
export class ClubChangeNotifierService {
  private readonly logger = new Logger(ClubChangeNotifierService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService
  ) {}

  async memberAdded(
    club: Pick<ClubRef, 'id' | 'name'>,
    userId: string,
    actorId: string
  ) {
    await this.safely(() =>
      this.send([userId], club, 'club_member_added', actorId)
    );
  }

  async leaderAssigned(
    club: Pick<ClubRef, 'id' | 'name'>,
    userId: string,
    actorId: string
  ) {
    await this.safely(() =>
      this.send([userId], club, 'club_leader_assigned', actorId)
    );
  }

  /** Call after saving, with the club as it was before. */
  async statusChanged(
    before: ClubRef & { operationalStatus: ClubOperationalStatus },
    status: ClubOperationalStatus,
    actorId: string
  ) {
    const action = STATUS_ACTIONS[status];
    if (!action || before.operationalStatus === status) return;
    await this.safely(async () => {
      await this.send(await this.memberIds(before), before, action, actorId);
    });
  }

  /**
   * Call before deleting, run the result afterwards: the member list goes
   * with the club.
   */
  async prepareDeletion(
    club: ClubRef,
    actorId: string
  ): Promise<() => Promise<void>> {
    let userIds: string[] = [];
    await this.safely(async () => {
      userIds = await this.memberIds(club);
    });
    return () =>
      this.safely(() => this.send(userIds, club, 'club_deleted', actorId));
  }

  private async memberIds(club: ClubRef) {
    const members = await this.prisma.clubMember.findMany({
      where: { clubId: club.id, status: MemberStatus.ACTIVE },
      select: { userId: true },
    });
    return [club.hostId, ...members.map((member) => member.userId)];
  }

  private async send(
    userIds: string[],
    club: Pick<ClubRef, 'id' | 'name'>,
    action: ClubAction,
    actorId: string
  ) {
    const recipients = userIds.filter((id) => id !== actorId);
    if (recipients.length === 0) return;
    const data = {
      action,
      clubName: club.name,
      // Nothing is left to open once it is deleted.
      ...(action !== 'club_deleted' && { clubId: club.id }),
    };
    const { title, message } = storedPushText(data);
    await this.notifications.createManyForUsers(
      recipients,
      NotificationType.CLUB,
      title,
      message,
      data
    );
  }

  private async safely(work: () => Promise<void>) {
    try {
      await work();
    } catch (error) {
      this.logger.warn(`Club change notification failed: ${String(error)}`);
    }
  }
}
