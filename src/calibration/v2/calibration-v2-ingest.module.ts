import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Module,
  NotFoundException,
  Post,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { AuthModule } from '../../auth/auth.module';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { migrationUsesSsl } from '../../config/db-synchronize';
import { calibrationQueryAccess } from '../calibration-access';
import { createCloudinaryGateway } from '../calibration-cloudinary-archive';
import { intakeSemanticCaller } from '../intake-semantic-client';
import type { SqlRunner } from '../relational/calibration-relational';
import type { V2PhotoStore } from './calibration-v2';
import {
  archiveSyntheticV2Photo,
  assertV2SyntheticSql,
  assertV2SyntheticTarget,
  draftV2Ingest,
  registerSyntheticV2Case,
  type V2Corrections,
} from './calibration-v2-ingest';

type PrepareBody = { text?: string; photoCount?: number };
type RegisterBody = {
  subjectId?: string;
  text?: string;
  photoCount?: number;
  reviewToken?: string;
  corrections?: V2Corrections;
};
type PhotoBody = { subjectId?: string; photoId?: string; contentBase64?: string };

@Controller('api/calibration/v2/ingest')
@UseGuards(JwtAuthGuard)
export class CalibrationV2IngestController {
  runner?: SqlRunner;
  photoGateway?: V2PhotoStore;

  @Post('prepare')
  prepare(@CurrentUser() user: AuthenticatedUser, @Body() body: PrepareBody) {
    return this.guard(user, async () => {
      const text = String(body?.text ?? '');
      if (text.trim().length === 0 || text.length > 20000) throw new Error('invalid');
      const photoCount = body?.photoCount ?? 0;
      if (!Number.isInteger(photoCount) || photoCount < 0 || photoCount > 12) throw new Error('invalid');
      assertV2SyntheticTarget(process.env, String(process.env.DATABASE_URL ?? 'postgres://local@127.0.0.1/unused'));
      const interpret = intakeSemanticCaller(process.env);
      return draftV2Ingest({ text, photoCount, interpret });
    });
  }

  @Post('register')
  register(@CurrentUser() user: AuthenticatedUser, @Body() body: RegisterBody) {
    return this.guard(user, async () => {
      const text = String(body?.text ?? '');
      const subjectId = String(body?.subjectId ?? '').trim().toUpperCase();
      const reviewToken = String(body?.reviewToken ?? '');
      if (!text.trim() || text.length > 20000 || !reviewToken) throw new Error('invalid');
      const photoCount = body?.photoCount ?? 0;
      if (!Number.isInteger(photoCount) || photoCount < 0 || photoCount > 12) throw new Error('invalid');
      const corrections = readCorrections(body?.corrections);
      const recordedAt = new Date().toISOString();
      const interpret = intakeSemanticCaller(process.env);
      const run = (db: SqlRunner) => registerSyntheticV2Case(db, process.env, {
        subjectId,
        text,
        photoCount,
        reviewToken,
        corrections,
        recordedAt,
        interpret,
      });
      const saved = this.runner
        ? await run(this.runner)
        : await withV2SyntheticWrite(process.env, run);
      return { status: saved.status, subjectId: saved.subjectId, version: saved.version };
    });
  }

  @Post('photos')
  photos(@CurrentUser() user: AuthenticatedUser, @Body() body: PhotoBody) {
    return this.guard(user, async () => {
      const subjectId = String(body?.subjectId ?? '').trim().toUpperCase();
      const photoId = String(body?.photoId ?? '').trim().toUpperCase();
      const encoded = String(body?.contentBase64 ?? '').replace(/\s/g, '');
      if (!/^IMG-\d{6}$/.test(photoId) || encoded.length === 0 || encoded.length > 8_000_000) throw new Error('invalid');
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.length === 0 || bytes.length > 5 * 1024 * 1024) throw new Error('invalid');
      const gateway = this.photoGateway ?? createCloudinaryGateway(process.env) ?? unavailablePhotoStore();
      const run = (db: SqlRunner) => archiveSyntheticV2Photo(db, process.env, gateway, { subjectId, photoId, bytes });
      const saved = this.runner ? await run(this.runner) : await withV2SyntheticWrite(process.env, run);
      return { subjectId, photoId, storageStatus: saved.storageStatus, archiveStatus: saved.archiveStatus };
    });
  }

  private async guard<T>(user: AuthenticatedUser, work: () => Promise<T>): Promise<T> {
    const access = calibrationQueryAccess(process.env, user);
    if (access === 'hidden') throw new NotFoundException();
    if (access === 'forbidden') throw new ForbiddenException();
    try {
      return await work();
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      if (message === 'invalid' || message === 'pendiente' || message === 'revision' || message === 'sha_conflict') {
        throw new BadRequestException('El expediente sintético queda pendiente. No se registró.');
      }
      if (message === 'humana' || message === 'heritage' || message.includes('Heritage')) {
        throw new ForbiddenException();
      }
      throw new ServiceUnavailableException('El registro sintético V2 no está disponible.');
    }
  }
}

function unavailablePhotoStore(): V2PhotoStore {
  return {
    async upload() { throw new Error('cloudinary'); },
    async download() { throw new Error('cloudinary'); },
  };
}

function readCorrections(value: V2Corrections | undefined): V2Corrections | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const corrections: V2Corrections = {};
  if (value.make != null) corrections.make = String(value.make);
  if (value.model != null) corrections.model = String(value.model);
  if (value.year != null) {
    const year = Number(value.year);
    if (!Number.isInteger(year)) throw new Error('invalid');
    corrections.year = year;
  }
  return corrections;
}

export async function withV2SyntheticWrite<T>(env: NodeJS.ProcessEnv, work: (db: SqlRunner) => Promise<T>): Promise<T> {
  const url = String(env.DATABASE_URL ?? '').trim();
  assertV2SyntheticTarget(env, url);
  const { Client } = await import('pg');
  const client = new Client({
    connectionString: url,
    ssl: migrationUsesSsl(url, env.DATABASE_SSL) ? { rejectUnauthorized: false } : false,
    options: '-c statement_timeout=15000',
  });
  await client.connect();
  const writer: SqlRunner = {
    async query<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<R> {
      assertV2SyntheticSql(sql);
      const result = await client.query(sql, params ? [...params] : []);
      return result.rows as R;
    },
  };
  try {
    return await work(writer);
  } finally {
    await client.end().catch(() => undefined);
  }
}

@Module({
  imports: [AuthModule],
  controllers: [CalibrationV2IngestController],
})
export class CalibrationV2IngestModule {}
