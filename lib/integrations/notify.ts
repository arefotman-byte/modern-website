import type { Logger, Notifier } from '../core/types.ts';

/**
 * Placeholder until the owner picks email or WhatsApp (pending form answer).
 * Logs order ids and kinds only: no names, phones or addresses in logs (ASVS 14.2.4).
 */
export function createLogNotifier(log: Logger): Notifier {
  return {
    async notify(notice) {
      log.info('owner notice', { kind: notice.kind, orderId: notice.orderId, productId: notice.productId, detail: notice.detail });
    },
  };
}
