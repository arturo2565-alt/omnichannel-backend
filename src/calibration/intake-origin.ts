/**
 * Procedencia del ingreso nuevo. Los documentos ya archivados no tienen este
 * campo y no se migran: su ausencia es historica, no una cotización del agente.
 * Una cotización del agente no entra al conjunto humano verificado.
 */

export const HUMAN_INTAKE_ORIGIN = 'autofix_human' as const;
export const AGENT_INTAKE_ORIGIN = 'pegazuz_agent' as const;

export type IntakeOrigin = typeof HUMAN_INTAKE_ORIGIN | typeof AGENT_INTAKE_ORIGIN;
export type StoredIntakeOrigin = IntakeOrigin | 'historical_unspecified';

const AGENT_KINDS = new Set(['pegazuz_agent_quote', 'pegazuz_agent_repair_quote', 'pegazuz_agent_commercial_quote']);

export function storedIntakeOrigin(document: unknown): StoredIntakeOrigin {
  if (!document || typeof document !== 'object' || Array.isArray(document)) return 'historical_unspecified';
  const origin = (document as { intake_origin?: unknown }).intake_origin;
  if (origin == null) return 'historical_unspecified';
  if (origin === HUMAN_INTAKE_ORIGIN || origin === AGENT_INTAKE_ORIGIN) return origin;
  return 'historical_unspecified';
}

export function isAgentIntake(value: unknown): boolean {
  if (value === AGENT_INTAKE_ORIGIN) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.origin === AGENT_INTAKE_ORIGIN || record.intake_origin === AGENT_INTAKE_ORIGIN) return true;
  const source = record.source;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return false;
  return AGENT_KINDS.has(String((source as { kind?: unknown }).kind ?? ''));
}
