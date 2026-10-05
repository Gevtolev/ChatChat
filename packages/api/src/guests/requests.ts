import { randomUUID } from 'crypto';
import { SystemRoles } from 'librechat-data-provider';
import type { RequestHandler } from 'express';
import type { ServerRequest } from '~/types/http';

export type GuestRequest = ServerRequest & {
  finishGuestRequest?: () => Promise<void>;
  guestGenerationStarted?: boolean;
};

export interface GuestRequestDeps {
  acquireGuestRequest: (userId: string, requestId: string) => Promise<boolean>;
  releaseGuestRequest: (userId: string, requestId: string) => Promise<boolean>;
  logger: { error: (message: string, error: Error) => void };
}

export function createGuestRequestMiddleware(deps: GuestRequestDeps): RequestHandler {
  return async (request, res, next) => {
    const req = request as GuestRequest;
    if (req.finishGuestRequest) {
      next();
      return;
    }
    if (req.user?.provider !== 'anonymous' && req.user?.role !== SystemRoles.GUEST) {
      next();
      return;
    }
    if (!['POST', 'DELETE'].includes(req.method)) {
      next();
      return;
    }
    const userId = req.user.id;
    const requestId = randomUUID();
    try {
      if (!(await deps.acquireGuestRequest(userId, requestId))) {
        res.status(401).json({ message: 'Session no longer available' });
        return;
      }
      let finishing: Promise<void> | undefined;
      const finish = () => {
        finishing ??= deps.releaseGuestRequest(userId, requestId).then(() => undefined);
        return finishing;
      };
      req.finishGuestRequest = finish;
      const onFinish = () => {
        if (req.guestGenerationStarted) return;
        void finish().catch((error: Error) =>
          deps.logger.error('[guest request] Release failed', error),
        );
      };
      res.once('finish', onFinish);
      next();
    } catch (error) {
      next(error);
    }
  };
}
