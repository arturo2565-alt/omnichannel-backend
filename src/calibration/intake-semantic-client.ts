import { resolveOpenAiModel } from '../chat/openai-model-config';
import { createOpenAiClient } from '../config/staging-openai';
import { isStagingRuntime } from '../config/staging-guard';
import { SEMANTIC_INSTRUCTION, SEMANTIC_RESPONSE_SCHEMA, semanticModeOf, semanticModelInput } from './intake-semantic';

/**
 * Llamada de staging al extractor rápido ya configurado.
 * Producción no obtiene cliente. El sandbox apagado sigue inerte.
 */

export function intakeSemanticCaller(env: NodeJS.ProcessEnv): ((text: string) => Promise<unknown>) | undefined {
  if (!semanticModeOf(env) || !isStagingRuntime(env)) return undefined;
  return (text) => requestIntakeInterpretation(env, text);
}

export function semanticSampling(model: string): { temperature?: 0 } {
  if (model.toLowerCase().includes('gpt-6')) return {};
  return { temperature: 0 };
}

export function semanticResponseFormat(): {
  type: 'json_schema';
  json_schema: { name: 'intake_semantic'; strict: true; schema: typeof SEMANTIC_RESPONSE_SCHEMA };
} {
  return {
    type: 'json_schema',
    json_schema: {
      name: 'intake_semantic',
      strict: true,
      schema: SEMANTIC_RESPONSE_SCHEMA,
    },
  };
}

export async function requestIntakeInterpretation(env: NodeJS.ProcessEnv, text: string): Promise<unknown> {
  if (!isStagingRuntime(env)) throw new Error('semantic_failed');
  const started = Date.now();
  try {
    const client = createOpenAiClient(env);
    const model = resolveOpenAiModel('fast', env);
    const completion = await client.chat.completions.create({
      model,
      ...semanticSampling(model),
      response_format: semanticResponseFormat(),
      messages: [
        { role: 'system', content: SEMANTIC_INSTRUCTION },
        { role: 'user', content: semanticModelInput(text) },
      ],
    }, { timeout: 20_000 });
    const content = completion.choices[0]?.message?.content ?? '';
    return {
      interpretation: JSON.parse(content),
      usage: {
        inputTokens: completion.usage?.prompt_tokens ?? null,
        outputTokens: completion.usage?.completion_tokens ?? null,
        latencyMs: Date.now() - started,
      },
    };
  } catch {
    throw new Error('semantic_failed');
  }
}
