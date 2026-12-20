import type { Config } from '../config.js';
import { FakeGateway, StripeGateway, type BillingGateway } from './gateway.js';
import { FakeProviders, LiveProviders, type MessagingProviders } from '../messaging/providers.js';

export function createGateway(config: Config): BillingGateway {
  if (config.BILLING_PROVIDER === 'stripe') return new StripeGateway(config.STRIPE_SECRET_KEY!);
  return new FakeGateway(config.APP_PUBLIC_URL);
}

export function createMessaging(config: Config): MessagingProviders {
  if (config.MESSAGING_MODE !== 'fake') {
    return new LiveProviders(config.WHATSAPP_GRAPH_VERSION, config.EVOLUTION_API_KEY ? { url: config.EVOLUTION_URL, apiKey: config.EVOLUTION_API_KEY, origin: config.EVOLUTION_ORIGIN } : null);
  }
  const f = new FakeProviders();
  f.evoAutoOpenAfter = 3;
  // Desenvolvimento: uma conta do WhatsApp simulada para testar o "Conectar com a Meta" e os modelos
  f.metaWabas.set('1000000000001', {
    phones: [{ id: '1000000000101', displayNumber: '5521999990101', verifiedName: 'Loja Demonstração' }],
    templates: [
      { id: '700001', name: 'boas_vindas', language: 'pt_BR', status: 'APPROVED', category: 'UTILITY', rejectedReason: null, body: 'Olá {{1}}, obrigado pelo contato!', params: 1, sendable: true },
      { id: '700002', name: 'promo_mes', language: 'pt_BR', status: 'PENDING', category: 'MARKETING', rejectedReason: null, body: 'Novidades do mês na loja!', params: 0, sendable: true },
      { id: '700003', name: 'cobranca_antiga', language: 'pt_BR', status: 'REJECTED', category: 'UTILITY', rejectedReason: 'INVALID_FORMAT', body: 'Pague agora', params: 0, sendable: true },
    ],
  });
  return f;
}
