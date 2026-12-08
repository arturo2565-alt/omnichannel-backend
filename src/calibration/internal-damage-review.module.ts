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
import { CalibrationGithubApp, readGithubAppConfig, type GithubInstallationGrant } from './calibration-github-app';
import {
  InternalDamageError,
  InternalDamageGithub,
  correctInternalDamage,
  type InternalDamageFiles,
} from './internal-damage';

const CONFIRM_KEYS = new Set(['subjectId', 'warningReviewed', 'registered']);
const CLIENT_AUTHORITY = ['validated', 'operatorRole', 'operator_role', 'email', 'name', 'role', 'price', 'severity', 'confirmedDamage'];

@Controller('api/calibration')
@UseGuards(JwtAuthGuard)
export class InternalDamageReviewController {
  constructor(@Optional() @Inject('internal-damage-files') private readonly files?: InternalDamageFiles) {}

  @Post('internal-damage')
  confirm(@CurrentUser() user: AuthenticatedUser, @Body() body: unknown) {
    return this.run(() => correctInternalDamage(this.writer(), process.env, user, parseConfirm(body)));
  }

  private writer(): InternalDamageFiles {
    if (this.files) return this.files;
    return openInternalDamageFiles(process.env, fetch);
  }

  private async run<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      if (err instanceof InternalDamageError) {
        if (err.code === 'hidden' || err.code === 'missing') throw new NotFoundException();
        if (err.code === 'forbidden') throw new ForbiddenException();
        if (err.code === 'unauthorized') throw new UnauthorizedException();
        throw new BadRequestException();
      }
      throw new ServiceUnavailableException();
    }
  }
}

export function internalDamageWriteGrantAllowed(grant: GithubInstallationGrant | null): boolean {
  if (!grant || grant.repositorySelection !== 'selected') return false;
  if (grant.permissions.contents !== 'write') return false;
  const metadata = grant.permissions.metadata;
  if (metadata != null && metadata !== 'read') return false;
  return Object.keys(grant.permissions).every((key) => key === 'contents' || key === 'metadata');
}

export function openInternalDamageFiles(env: NodeJS.ProcessEnv, transport: typeof fetch): InternalDamageFiles {
  let config: ReturnType<typeof readGithubAppConfig>;
  try {
    config = readGithubAppConfig(env);
  } catch {
    throw new InternalDamageError('rejected');
  }
  if (!config) throw new InternalDamageError('rejected');
  const app = new CalibrationGithubApp(config, transport);
  return new InternalDamageGithub(transport, async () => {
    const token = await app.authorization();
    if (!internalDamageWriteGrantAllowed(app.installationGrant()) || !token.startsWith('ghs_')) {
      throw new InternalDamageError('rejected');
    }
    return `Bearer ${token}`;
  });
}

function parseConfirm(body: unknown): { subjectId: string; warningReviewed: true; registered: boolean } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new InternalDamageError('invalid');
  const record = body as Record<string, unknown>;
  if (CLIENT_AUTHORITY.some((key) => Object.prototype.hasOwnProperty.call(record, key))) throw new InternalDamageError('rejected');
  if (Object.keys(record).some((key) => !CONFIRM_KEYS.has(key))) throw new InternalDamageError('rejected');
  if (typeof record.subjectId !== 'string' || record.warningReviewed !== true || typeof record.registered !== 'boolean') {
    throw new InternalDamageError('rejected');
  }
  return { subjectId: record.subjectId, warningReviewed: true, registered: record.registered };
}

@Module({
  imports: [AuthModule],
  controllers: [InternalDamageReviewController],
})
export class InternalDamageReviewModule {}
