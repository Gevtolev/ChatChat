import type { Types } from 'mongoose';

export interface GuestSweepDeps {
  sweepExpiredGuests: (
    limit?: number,
    onClaimed?: (guest: { _id: Types.ObjectId | string; tenantId?: string }) => Promise<void>,
  ) => Promise<number>;
  recoverClaimedGuests: GuestSweepDeps['sweepExpiredGuests'];
  prepareGuestMigration?: (guestId: string, tenantId?: string) => Promise<void>;
  runAsSystem: <T>(fn: () => Promise<T>) => Promise<T>;
  logger: { error: (message: string, error: Error) => void };
}

export function startGuestSweep(deps: GuestSweepDeps): NodeJS.Timeout {
  let isSweeping = false;
  const runSweep = async () => {
    if (isSweeping) return;
    isSweeping = true;
    try {
      const prepare = deps.prepareGuestMigration;
      const onClaimed = prepare
        ? (guest: { _id: Types.ObjectId | string; tenantId?: string }) =>
            prepare(guest._id.toString(), guest.tenantId)
        : undefined;
      await deps.runAsSystem(async () => {
        try {
          await deps.recoverClaimedGuests(100, onClaimed);
        } catch (error) {
          deps.logger.error(
            '[startGuestSweep] Claimed guest recovery failed:',
            error instanceof Error ? error : new Error(String(error)),
          );
        }
        await deps.sweepExpiredGuests(100, onClaimed);
      });
    } catch (error) {
      deps.logger.error(
        '[startGuestSweep] Guest cleanup failed:',
        error instanceof Error ? error : new Error(String(error)),
      );
    } finally {
      isSweeping = false;
    }
  };
  void runSweep();
  const timer = setInterval(runSweep, 3600000);
  timer.unref();
  return timer;
}
