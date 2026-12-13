import Anthropic from '@anthropic-ai/sdk';
import type { Config } from '../config.js';

/**
 * Modelo de linguagem do LeverAI. Fica atrás de uma interface para os testes usarem um
 * modelo roteirizado (o serviço externo é o único "dublê"; banco e regras são reais).
 */
export type AiRequest = Anthropic.Beta.MessageCreateParamsNonStreaming;
export type AiMessage = Anthropic.Beta.BetaMessage;
export interface AiModel {
  readonly model: string;
  create(req: AiRequest): Promise<AiMessage>;
}

export class AnthropicModel implements AiModel {
  private client: Anthropic;
  constructor(apiKey: string, readonly model: string) {
    this.client = new Anthropic({ apiKey, timeout: 120_000, maxRetries: 2 });
  }
  create(req: AiRequest) {
    return this.client.beta.messages.create(req);
  }
}

export function createAiModel(config: Config): AiModel | null {
  return config.ANTHROPIC_API_KEY ? new AnthropicModel(config.ANTHROPIC_API_KEY, config.LEVERAI_MODEL) : null;
}
