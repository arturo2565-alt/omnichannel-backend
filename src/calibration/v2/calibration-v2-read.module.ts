import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  Logger,
  Module,
  NotFoundException,
  Param,
  Query,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { AuthModule } from '../../auth/auth.module';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { calibrationQueryAccess } from '../calibration-access';
import { CalibrationQueryError } from '../calibration-query';
import type { SqlRunner } from '../relational/calibration-relational';
import {
  listV2Cases,
  measureV2Read,
  readV2CaseFile,
  readV2Outbox,
  readV2Photos,
  readV2Summary,
  withV2Read,
  type V2ReadQuery,
} from './calibration-v2-read';

export class CalibrationV2ReadService {
  constructor(private readonly runner?: SqlRunner) {}

  read<T>(work: (db: SqlRunner) => Promise<T>): Promise<T> {
    if (this.runner) return work(this.runner);
    return withV2Read(process.env, work);
  }
}

@Controller('api/calibration/v2')
@UseGuards(JwtAuthGuard)
export class CalibrationV2ReadController {
  private readonly logger = new Logger('CalibrationV2Read');

  constructor(private readonly cases: CalibrationV2ReadService) {}

  @Get('summary')
  summary(@CurrentUser() user: AuthenticatedUser) {
    return this.run(user, 'summary', (db) => readV2Summary(db));
  }

  @Get('cases')
  casesList(@CurrentUser() user: AuthenticatedUser, @Query() query: V2ReadQuery) {
    return this.run(user, 'cases', (db) => listV2Cases(db, query));
  }

  @Get('cases/:subjectId')
  detail(@CurrentUser() user: AuthenticatedUser, @Param('subjectId') subjectId: string) {
    return this.run(user, 'case', async (db) => {
      const file = await readV2CaseFile(db, subjectId);
      if (file == null) throw new CalibrationQueryError('missing');
      return file;
    });
  }

  @Get('cases/:subjectId/photos')
  photos(@CurrentUser() user: AuthenticatedUser, @Param('subjectId') subjectId: string) {
    return this.run(user, 'photos', (db) => readV2Photos(db, subjectId));
  }

  @Get('cases/:subjectId/outbox')
  outbox(@CurrentUser() user: AuthenticatedUser, @Param('subjectId') subjectId: string) {
    return this.run(user, 'outbox', (db) => readV2Outbox(db, subjectId));
  }

  private async run<T>(user: AuthenticatedUser, endpoint: string, work: (db: SqlRunner) => Promise<T>): Promise<T> {
    const access = calibrationQueryAccess(process.env, user);
    if (access === 'hidden') throw new NotFoundException();
    if (access === 'forbidden') throw new ForbiddenException();
    try {
      const measured = await measureV2Read(() => this.cases.read(work));
      this.logger.log(JSON.stringify({ event: 'calibration_v2_read', endpoint, totalMs: measured.ms }));
      return measured.result;
    } catch (err) {
      if (err instanceof CalibrationQueryError && err.code === 'missing') throw new NotFoundException();
      if (err instanceof Error && err.message === 'invalid') throw new BadRequestException('La consulta no es válida.');
      throw new ServiceUnavailableException('La consulta V2 no está disponible.');
    }
  }
}

@Module({
  imports: [AuthModule],
  controllers: [CalibrationV2ReadController],
  providers: [CalibrationV2ReadService],
})
export class CalibrationV2ReadModule {}
