import { IsBoolean } from 'class-validator';

export class UpdateActivityBadgesDto {
  @IsBoolean()
  enabled: boolean;
}
