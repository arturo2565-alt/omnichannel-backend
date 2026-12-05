import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Inject,
  Module,
  NotFoundException,
  Optional,
  Post,
  ServiceUnavailableException,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { calibrationQueryAccess } from './calibration-access';
import { CalibrationGithubApp, readGithubAppConfig, type GithubInstallationGrant } from './calibration-github-app';
import {
  PaintScopeError,
  PaintScopeGithub,
  confirmPaintScope,
  rejectPaintScopeClient,
  type PaintScopeFiles,
} from './paint-scope-annotation';
import type { PaintBodywork, PaintBodyworkIntensity, PaintCoverage, PaintMode } from './paint-scope';

const CONFIRM_KEYS = new Set(['subjectId', 'mode', 'coverage', 'bodywork', 'bodyworkIntensity', 'scopeReviewed']);
const MODES = new Set(['same_color', 'color_change', 'unknown']);
const COVERAGES = new Set(['exterior', 'exterior_and_interiors', 'unknown']);
const BODYWORK = new Set(['included', 'not_included', 'unknown']);
const INTENSITIES = new Set(['light', 'moderate', 'major', 'unknown']);

@Controller('api/calibration')
@UseGuards(JwtAuthGuard)
export class PaintScopeReviewController {
  constructor(@Optional() @Inject('paint-scope-files') private readonly files?: PaintScopeFiles) {}

  @Post('paint-scope')
  confirm(@CurrentUser() user: AuthenticatedUser, @Body() body: unknown) {
    return this.run(user, () => {
      const request = parseConfirm(body);
      const access = calibrationQueryAccess(process.env, user);
      if (access === 'hidden') throw new PaintScopeError('hidden');
      if (!user) throw new PaintScopeError('unauthorized');
      if (access !== 'open') throw new PaintScopeError('forbidden');
      return confirmPaintScope(this.writer(), process.env, user, request);
    });
  }

  private writer(): PaintScopeFiles {
    if (this.files) return this.files;
    return openPaintScopeFiles(process.env, fetch);
  }

  private async run<T>(user: AuthenticatedUser | undefined, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      if (err instanceof PaintScopeError) {
        if (err.code === 'hidden' || err.code === 'missing') throw new NotFoundException();
        if (err.code === 'forbidden') throw new ForbiddenException();
        if (err.code === 'unauthorized') throw new UnauthorizedException();
        throw new BadRequestException();
      }
      throw new ServiceUnavailableException();
    }
  }
}

export function paintScopeWriteGrantAllowed(grant: GithubInstallationGrant | null): boolean {
  if (!grant || grant.repositorySelection !== 'selected') return false;
  if (grant.permissions.contents !== 'write') return false;
  const metadata = grant.permissions.metadata;
  if (metadata != null && metadata !== 'read') return false;
  return Object.keys(grant.permissions).every((key) => key === 'contents' || key === 'metadata');
}

export function openPaintScopeFiles(env: NodeJS.ProcessEnv, transport: typeof fetch): PaintScopeFiles {
  let config: ReturnType<typeof readGithubAppConfig>;
  try {
    config = readGithubAppConfig(env);
  } catch {
    throw new Error('paint scope writer unavailable');
  }
  if (!config) throw new Error('paint scope writer unavailable');
  const app = new CalibrationGithubApp(config, transport);
  return new PaintScopeGithub(transport, async () => {
    try {
      const token = await app.authorization();
      if (!paintScopeWriteGrantAllowed(app.installationGrant()) || !token.startsWith('ghs_')) {
        throw new Error('paint scope writer unavailable');
      }
      return `Bearer ${token}`;
    } catch (err) {
      if (err instanceof PaintScopeError) throw err;
      throw new Error('paint scope writer unavailable');
    }
  });
}

function parseConfirm(body: unknown): {
  subjectId: string;
  mode: PaintMode;
  coverage: PaintCoverage;
  bodywork: PaintBodywork;
  bodyworkIntensity: PaintBodyworkIntensity;
  scopeReviewed: true;
} {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new PaintScopeError('invalid');
  const record = body as Record<string, unknown>;
  rejectPaintScopeClient(record, CONFIRM_KEYS);
  if (typeof record.subjectId !== 'string' || !/^CQ-\d{6}$/.test(record.subjectId) || record.scopeReviewed !== true) {
    throw new PaintScopeError('rejected');
  }
  if (!MODES.has(String(record.mode)) || !COVERAGES.has(String(record.coverage)) || !BODYWORK.has(String(record.bodywork)) || !INTENSITIES.has(String(record.bodyworkIntensity))) {
    throw new PaintScopeError('invalid');
  }
  return {
    subjectId: record.subjectId,
    mode: record.mode as PaintMode,
    coverage: record.coverage as PaintCoverage,
    bodywork: record.bodywork as PaintBodywork,
    bodyworkIntensity: record.bodyworkIntensity as PaintBodyworkIntensity,
    scopeReviewed: true,
  };
}

@Module({
  imports: [AuthModule],
  controllers: [PaintScopeReviewController],
})
export class PaintScopeReviewModule {}
