import { ApiProperty } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsString } from 'class-validator';

/**
 * Sessions a host cancels in one go. Each one still goes through the
 * single-session cancel rules (PREPARING only, no crawled sessions, approved
 * players notified), so the cap matches the bulk edit's.
 */
export class BulkCancelSessionsDto {
  @ApiProperty({ type: [String], minItems: 1, maxItems: 100 })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsString({ each: true })
  sessionIds: string[];
}
