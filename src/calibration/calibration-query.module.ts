import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Logger,
  NotFoundException,
  Param,
  Query,
  ServiceUnavailableException,
  Module,
  type OnModuleInit,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import {
  CalibrationQueryError,
  calibrationQueryAccess,
  listCalibrationCases,
  listCalibrationOpportunities,
  listCalibrationRepairWork,
  listCalibrationRepairs,
  readCalibrationCase,
  readCalibrationEvidence,
  listCalibrationEvidence,
  readCalibrationPhoto,
  readCalibrationQuote,
  readCalibrationRepair,
  readCalibrationSummary,
  listCalibrationSeverity,
  type CalibrationArchive,
  type QueryList,
} from './calibration-query';
import { liveCalibrationArchive } from './calibration-query-source';
import { registerFreshnessInvalidator } from './calibration-read-cache';
import { measureCalibrationRead, publicCalibrationSpan } from './calibration-read-meter';
import type { CentroRequest } from './relational/calibration-api-equivalence';
import { resolveCalibrationStores } from './relational/calibration-relational';
import { invalidateReadFreshness } from './relational/calibration-read-freshness';
import { finishCalibrationRead, observeServedCalibrationShadow, openPrivateCalibrationRead, skippedShadowReport } from './relational/calibration-shadow';

export class CalibrationQueryService {
  constructor(private readonly archive?: CalibrationArchive) {}

  open(env: NodeJS.ProcessEnv): CalibrationArchive {
    if (this.archive) return this.archive;
    return liveCalibrationArchive(env);
  }
}

/**
 * Consulta autenticada. Permanece oculta hasta CALIBRATION_READ_ENABLED=true
 * en staging. No registra CalibrationModule ni abre escritura.
 */
@Controller('api/calibration')
@UseGuards(JwtAuthGuard)
export class CalibrationQueryController {
  private readonly logger = new Logger('CalibrationQuery');

  constructor(private readonly archive: CalibrationQueryService) {}

  @Get('summary')
  summary(@CurrentUser() user: AuthenticatedUser) {
    return this.run(user, 'summary', (archive) => readCalibrationSummary(archive), { endpoint: 'summary' });
  }

  @Get('cases')
  cases(@CurrentUser() user: AuthenticatedUser, @Query() query: QueryList) {
    return this.run(user, 'cases', (archive) => listCalibrationCases(archive, query), { endpoint: 'cases', query });
  }

  @Get('cases/:caseId')
  caseDetail(@CurrentUser() user: AuthenticatedUser, @Param('caseId') caseId: string) {
    return this.run(user, 'case', (archive) => readCalibrationCase(archive, caseId), { endpoint: 'case', caseId });
  }

  @Get('cases/:caseId/photos/:photoId')
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async photo(
    @CurrentUser() user: AuthenticatedUser,
    @Param('caseId') caseId: string,
    @Param('photoId') photoId: string,
  ): Promise<StreamableFile> {
    const image = await this.run(user, 'photo', (archive) => readCalibrationPhoto(archive, caseId, photoId));
    return new StreamableFile(image.bytes, { type: image.mime, disposition: 'inline' });
  }

  @Get('opportunities')
  opportunities(@CurrentUser() user: AuthenticatedUser, @Query() query: QueryList) {
    return this.run(user, 'opportunities', (archive) => listCalibrationOpportunities(archive, query), { endpoint: 'opportunities', query });
  }

  @Get('quotes/:quoteId')
  quote(@CurrentUser() user: AuthenticatedUser, @Param('quoteId') quoteId: string) {
    return this.run(user, 'quote', (archive) => readCalibrationQuote(archive, quoteId), { endpoint: 'quote', quoteId });
  }

  @Get('quotes/:quoteId/evidence')
  quoteEvidence(@CurrentUser() user: AuthenticatedUser, @Param('quoteId') quoteId: string) {
    return this.run(user, 'evidence', (archive) => listCalibrationEvidence(archive, quoteId));
  }

  @Get('quotes/:quoteId/evidence/:evidenceId')
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async quoteEvidencePhoto(
    @CurrentUser() user: AuthenticatedUser,
    @Param('quoteId') quoteId: string,
    @Param('evidenceId') evidenceId: string,
  ): Promise<StreamableFile> {
    const image = await this.run(user, 'evidence-photo', (archive) => readCalibrationEvidence(archive, quoteId, evidenceId));
    return new StreamableFile(image.bytes, { type: image.mime, disposition: 'inline' });
  }

  @Get('repairs')
  repairs(@CurrentUser() user: AuthenticatedUser, @Query() query: QueryList) {
    return this.run(user, 'repairs', (archive) => listCalibrationRepairs(archive, query));
  }

  @Get('repair-work')
  repairWork(@CurrentUser() user: AuthenticatedUser, @Query() query: QueryList) {
    return this.run(user, 'repair-work', (archive) => listCalibrationRepairWork(archive, query), { endpoint: 'repair-work', query });
  }

  @Get('severity')
  severity(@CurrentUser() user: AuthenticatedUser, @Query() query: QueryList & {
    part?: string;
    treatment?: string;
    severity?: string;
    validation?: string;
    evidence?: string;
  }) {
    return this.run(user, 'severity', (archive) => listCalibrationSeverity(archive, query));
  }

  @Get('repairs/:quoteId')
  repair(@CurrentUser() user: AuthenticatedUser, @Param('quoteId') quoteId: string) {
    return this.run(user, 'repair', (archive) => readCalibrationRepair(archive, quoteId), { endpoint: 'repair', quoteId });
  }

  @Get('repairs/:quoteId/evidence')
  repairEvidence(@CurrentUser() user: AuthenticatedUser, @Param('quoteId') quoteId: string) {
    return this.run(user, 'evidence', (archive) => listCalibrationEvidence(archive, quoteId));
  }

  @Get('repairs/:quoteId/evidence/:evidenceId')
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async repairEvidencePhoto(
    @CurrentUser() user: AuthenticatedUser,
    @Param('quoteId') quoteId: string,
    @Param('evidenceId') evidenceId: string,
  ): Promise<StreamableFile> {
    const image = await this.run(user, 'evidence-photo', (archive) => readCalibrationEvidence(archive, quoteId, evidenceId));
    return new StreamableFile(image.bytes, { type: image.mime, disposition: 'inline' });
  }

  private async run<T>(
    user: AuthenticatedUser,
    endpoint: string,
    work: (archive: CalibrationArchive) => Promise<T>,
    request?: CentroRequest,
  ): Promise<T> {
    const started = Date.now();
    try {
      const access = calibrationQueryAccess(process.env, user);
      if (access === 'hidden') throw new CalibrationQueryError('hidden');
      if (access === 'forbidden') throw new CalibrationQueryError('forbidden');
      const stores = resolveCalibrationStores(process.env);
      if (stores.read === 'postgres') {
        const measured = await measureCalibrationRead(async () => {
          const selected = await openPrivateCalibrationRead(process.env);
          if (selected.serve === 'github') {
            return { store: 'github' as const, reason: selected.reason, body: await work(this.archive.open(process.env)) };
          }
          return { store: 'postgres' as const, reason: selected.reason, body: await work(selected.archive) };
        });
        this.logger.log(JSON.stringify({
          event: 'calibration_read',
          endpoint,
          store: measured.result.store,
          reason: measured.result.reason,
          totalMs: Date.now() - started,
          ...publicCalibrationSpan(measured.span),
        }));
        return measured.result.body;
      }
      const measured = await measureCalibrationRead(() => work(this.archive.open(process.env)));
      const finished = await finishCalibrationRead(process.env, measured.result, () => (
        request
          ? observeServedCalibrationShadow(process.env, { request, body: measured.result })
          : Promise.resolve(skippedShadowReport())
      ));
      this.logger.log(JSON.stringify({
        event: 'calibration_read',
        endpoint,
        totalMs: Date.now() - started,
        ...publicCalibrationSpan(measured.span),
      }));
      if (finished.shadow) {
        this.logger.log(JSON.stringify({
          event: 'calibration_shadow',
          endpoint,
          served: finished.shadow.served,
          equivalent: finished.shadow.equivalent,
          reason: finished.shadow.reason,
          githubCases: finished.shadow.githubCases,
          postgresCases: finished.shadow.postgresCases,
          fieldCount: finished.shadow.fieldCount ?? 0,
          sample: finished.shadow.sample ?? [],
          githubReads: finished.shadow.githubReads ?? 0,
        }));
      }
      return finished.body;
    } catch (err) {
      if (err instanceof CalibrationQueryError) {
        if (err.code === 'hidden' || err.code === 'missing') throw new NotFoundException();
        if (err.code === 'forbidden') throw new ForbiddenException();
        if (err.code === 'invalid') throw new BadRequestException('La consulta no es válida.');
      }
      const message = err instanceof Error ? err.message : '';
      const coverage = message.match(/cobertura ([a-z_]+)/);
      if (coverage) {
        this.logger.log(JSON.stringify({ event: 'calibration_coverage', endpoint, reason: coverage[1] }));
      }
      throw new ServiceUnavailableException('La consulta no está disponible.');
    }
  }
}

@Module({
  imports: [AuthModule],
  controllers: [CalibrationQueryController],
  providers: [CalibrationQueryService],
})
export class CalibrationQueryModule implements OnModuleInit {
  onModuleInit(): void {
    registerFreshnessInvalidator((writer) => invalidateReadFreshness(process.env, writer));
  }
}
