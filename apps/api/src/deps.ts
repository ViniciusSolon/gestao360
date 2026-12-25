import type { FocusTransport } from './lib/focusnfe.js';
import type { Config } from './config.js';
import type { Db } from './db/db.js';
import type { BillingGateway } from './billing/gateway.js';
import type { EmailSender } from './email/email.js';
import type { MessagingProviders } from './messaging/providers.js';
import type { AiModel } from './ai/model.js';
import type { PlacesProvider } from './prospect/places.js';
import type { HttpTransport } from './automation/http.js';

/** Dependências injetadas (facilita trocar serviços externos nos testes). */
export interface Deps {
  config: Config;
  db: Db;
  gateway: BillingGateway;
  email: EmailSender;
  /** Envio das campanhas (contas de cada empresa) */
  messaging: MessagingProviders;
  /** LeverAI (null = sem chave configurada) */
  ai?: AiModel | null;
  /** Caçadas: Google Places (sem ele, escolhe pelo MESSAGING_MODE) */
  places?: PlacesProvider;
  /** Bloco API das automações: resolver nomes e enviar (a checagem de endereço interno é sempre a real) */
  automationHttp?: HttpTransport;
  /** Emissor de NF-e (Focus NFe); sem ele, o envio real */
  focus?: FocusTransport;
}
