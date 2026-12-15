import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Module,
  NotFoundException,
  Post,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { IntakeAccessError, prepareHumanIntake, registerHumanIntake, type IntakeBody } from './intake-session';
import { intakeSemanticCaller } from './intake-semantic-client';
import { isAgentIntake } from './intake-origin';

/**
 * Ingreso privado de una cotización humana. No monta el controlador público
 * de ingesta y no entrega credenciales al navegador.
 */

const ROOT_KEYS = new Set(['text', 'photos', 'corrections', 'reviewToken', 'intakeReviewed', 'applySuggestedVehicle', 'vehicleSuggestionProof', 'vehicleSuggestionReviewToken', 'intakeSession', 'internalDamage', 'paintClass']);

@Controller('api/calibration/intake')
@UseGuards(JwtAuthGuard)
export class IntakeController {
  @Post('prepare')
  prepare(@CurrentUser() user: AuthenticatedUser, @Body() body: unknown) {
    return this.run(() => prepareHumanIntake(process.env, user, parseBody(body), { model: intakeSemanticCaller(process.env) }));
  }

  @Post('register')
  register(@CurrentUser() user: AuthenticatedUser, @Body() body: unknown) {
    return this.run(() => registerHumanIntake(process.env, user, parseBody(body), { model: intakeSemanticCaller(process.env) }));
  }

  private async run<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      throwIntakeHttp(err);
    }
  }
}

export function throwIntakeHttp(err: unknown): never {
  if (err instanceof IntakeAccessError) {
    if (err.code === 'hidden') throw new NotFoundException();
    if (err.code === 'forbidden') throw new ForbiddenException();
    if (err.code === 'unauthorized') throw new UnauthorizedException();
    if (err.code === 'INTAKE_PHOTO_CACHE_MISS') {
      throw new BadRequestException({
        statusCode: 400,
        code: 'INTAKE_PHOTO_CACHE_MISS',
        message: 'INTAKE_PHOTO_CACHE_MISS',
      });
    }
    if (err.code === 'rejected' || err.code === 'invalid') throw new BadRequestException();
  }
  throw new BadRequestException();
}

export function parseBody(body: unknown): IntakeBody {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new IntakeAccessError('invalid');
  const record = body as Record<string, unknown>;
  if (isAgentIntake(record)) throw new IntakeAccessError('rejected');
  if (Object.keys(record).some((key) => !ROOT_KEYS.has(key))) throw new IntakeAccessError('rejected');
  return record;
}

@Module({
  imports: [AuthModule],
  controllers: [IntakeController],
})
export class IntakeModule {}
