import { IsEnum } from 'class-validator';
import { CourtPassStatus } from '@prisma/client';

export class UpdateCourtPassStatusDto {
  @IsEnum(CourtPassStatus)
  status: CourtPassStatus;
}
