import { startGuestSweep } from './sweep';
import type { GuestSweepDeps } from './sweep';

describe('guest background cleanup', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('runs immediately and hourly in the system context without keeping the process alive', async () => {
    let systemContext = false;
    const observed: Array<{ system: boolean; limit: number | undefined }> = [];
    const deps: GuestSweepDeps = {
      recoverClaimedGuests: async () => 0,
      sweepExpiredGuests: async (limit) => {
        observed.push({ system: systemContext, limit });
        return 1;
      },
      runAsSystem: async (fn) => {
        systemContext = true;
        try {
          return await fn();
        } finally {
          systemContext = false;
        }
      },
      logger: { error: jest.fn() },
    };
    const timer = startGuestSweep(deps);
    await jest.advanceTimersByTimeAsync(0);
    expect(observed).toEqual([{ system: true, limit: 100 }]);
    expect(timer.hasRef()).toBe(false);
    await jest.advanceTimersByTimeAsync(3600000);
    expect(observed).toHaveLength(2);
    clearInterval(timer);
  });

  test('does not overlap cleanup runs and resumes after the pending sweep settles', async () => {
    let finish: (() => void) | undefined;
    let started = 0;
    const deps: GuestSweepDeps = {
      recoverClaimedGuests: async () => 0,
      sweepExpiredGuests: async () => {
        started++;
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return 0;
      },
      runAsSystem: (fn) => fn(),
      logger: { error: jest.fn() },
    };
    const timer = startGuestSweep(deps);
    await jest.advanceTimersByTimeAsync(7200000);
    expect(started).toBe(1);
    finish?.();
    await jest.advanceTimersByTimeAsync(3600000);
    expect(started).toBe(2);
    finish?.();
    clearInterval(timer);
  });

  test('logs failures and keeps later cleanup runs available', async () => {
    let attempts = 0;
    const error = new Error('database unavailable');
    const log = jest.fn();
    const deps: GuestSweepDeps = {
      recoverClaimedGuests: async () => 0,
      sweepExpiredGuests: async () => {
        if (++attempts === 1) throw error;
        return 0;
      },
      runAsSystem: (fn) => fn(),
      logger: { error: log },
    };
    const timer = startGuestSweep(deps);
    await jest.advanceTimersByTimeAsync(0);
    expect(log).toHaveBeenCalledWith(expect.any(String), error);
    await jest.advanceTimersByTimeAsync(3600000);
    expect(attempts).toBe(2);
    clearInterval(timer);
  });

  test('passes cleanup preparation into the database claim callback before deleting records', async () => {
    const sequence: string[] = [];
    const deps: GuestSweepDeps = {
      recoverClaimedGuests: async () => 0,
      sweepExpiredGuests: async (_limit, onClaimed) => {
        sequence.push('claimed');
        await onClaimed?.({ _id: 'guest-1', tenantId: 'tenant-1' });
        sequence.push('deleted');
        return 1;
      },
      prepareGuestMigration: async (guestId, tenantId) => {
        expect(guestId).toBe('guest-1');
        expect(tenantId).toBe('tenant-1');
        sequence.push('drained');
      },
      runAsSystem: (fn) => fn(),
      logger: { error: jest.fn() },
    };
    const timer = startGuestSweep(deps);
    await jest.advanceTimersByTimeAsync(0);
    expect(sequence).toEqual(['claimed', 'drained', 'deleted']);
    clearInterval(timer);
  });

  test('recovers expired claimed migrations before sweeping unclaimed guests with the same drain barrier', async () => {
    const sequence: string[] = [];
    const deps: GuestSweepDeps = {
      recoverClaimedGuests: async (_limit, onClaimed) => {
        sequence.push('recovery-claimed');
        await onClaimed?.({ _id: 'guest-1', tenantId: 'tenant-1' });
        sequence.push('recovered');
        return 1;
      },
      sweepExpiredGuests: async () => {
        sequence.push('swept');
        return 0;
      },
      prepareGuestMigration: async () => {
        sequence.push('drained');
      },
      runAsSystem: (fn) => fn(),
      logger: { error: jest.fn() },
    };
    const timer = startGuestSweep(deps);
    await jest.advanceTimersByTimeAsync(0);
    expect(sequence).toEqual(['recovery-claimed', 'drained', 'recovered', 'swept']);
    clearInterval(timer);
  });

  test('a failed claimed migration recovery does not starve expired unclaimed cleanup', async () => {
    let swept = false;
    const deps: GuestSweepDeps = {
      recoverClaimedGuests: async () => {
        throw new Error('persistent claimed conflict');
      },
      sweepExpiredGuests: async () => {
        swept = true;
        return 1;
      },
      runAsSystem: (fn) => fn(),
      logger: { error: jest.fn() },
    };
    const timer = startGuestSweep(deps);
    await jest.advanceTimersByTimeAsync(0);
    expect(swept).toBe(true);
    clearInterval(timer);
  });
});
