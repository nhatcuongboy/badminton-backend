import { Type } from 'class-transformer';
import { IsInt, Max, Min } from 'class-validator';

/** Query for the "Gợi ý cho bạn" list on the app's player search screen. */
export class SuggestUsersQueryDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(30)
  limit = 12;
}
