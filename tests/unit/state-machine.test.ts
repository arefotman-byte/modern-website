// I7: every status change follows one table; nothing moves an order backwards.
import { describe, expect, it } from 'vitest';
import { ORDER_STATUSES, TRANSITIONS } from '../../lib/core/orders.ts';

describe('I7 order state machine table', () => {
  it('lists every status and only known targets', () => {
    expect(Object.keys(TRANSITIONS).sort()).toEqual([...ORDER_STATUSES].sort());
    for (const targets of Object.values(TRANSITIONS)) for (const t of targets) expect(ORDER_STATUSES).toContain(t);
  });

  it('never returns to a reservation state once left', () => {
    for (const [from, targets] of Object.entries(TRANSITIONS)) {
      if (from === 'awaiting_payment' || from === 'cod_unverified') continue;
      expect(targets).not.toContain('awaiting_payment');
      expect(targets).not.toContain('cod_unverified');
    }
  });

  it('only a verified payment path leads to paid', () => {
    const into = Object.entries(TRANSITIONS).filter(([, t]) => t.includes('paid')).map(([f]) => f).sort();
    expect(into).toEqual(['awaiting_payment', 'expired']);
  });

  it('final outcomes are terminal', () => {
    for (const s of ['refused', 'canceled', 'dispute_won', 'dispute_lost'] as const) expect(TRANSITIONS[s]).toEqual([]);
  });
});
