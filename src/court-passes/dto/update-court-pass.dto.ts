import { PartialType } from '@nestjs/swagger';
import { CreateCourtPassDto } from './create-court-pass.dto';

export class UpdateCourtPassDto extends PartialType(CreateCourtPassDto) {}
