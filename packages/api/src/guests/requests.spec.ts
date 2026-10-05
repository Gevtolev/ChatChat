import express from 'express';
import { createGuestRequestMiddleware } from './requests';

interface HttpTest extends PromiseLike<{ status: number }> {
  expect(status: number): HttpTest;
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const request = require('supertest') as (app: express.Express) => {
  post(path: string): HttpTest;
};

describe('guest request admission', () => {
  it('does not release a background generation when the JSON response ends', async () => {
    let held = false;
    let finish: (() => Promise<void>) | undefined;
    const app = express();
    app.use((req, _res, next) => {
      Object.assign(req, { user: { id: 'guest', provider: 'anonymous' } });
      next();
    });
    app.use(
      createGuestRequestMiddleware({
        acquireGuestRequest: async () => {
          held = true;
          return true;
        },
        releaseGuestRequest: async () => {
          held = false;
          return true;
        },
        logger: { error: () => {} },
      }),
    );
    app.use(
      createGuestRequestMiddleware({
        acquireGuestRequest: async () => {
          throw new Error('Duplicate admission');
        },
        releaseGuestRequest: async () => {
          throw new Error('Duplicate release');
        },
        logger: { error: () => {} },
      }),
    );
    app.post('/chat', (req, res) => {
      const guestReq = req as typeof req & {
        guestGenerationStarted?: boolean;
        finishGuestRequest?: () => Promise<void>;
      };
      guestReq.guestGenerationStarted = true;
      finish = guestReq.finishGuestRequest;
      res.json({ started: true });
    });
    await request(app).post('/chat').expect(200);
    expect(held).toBe(true);
    await finish?.();
    expect(held).toBe(false);
  });

  it('rejects a request whose identity was claimed before admission', async () => {
    const app = express();
    app.use((req, _res, next) => {
      Object.assign(req, { user: { id: 'guest', provider: 'anonymous' } });
      next();
    });
    app.use(
      createGuestRequestMiddleware({
        acquireGuestRequest: async () => false,
        releaseGuestRequest: async () => {
          throw new Error('Not acquired');
        },
        logger: { error: () => {} },
      }),
    );
    app.post('/chat', (_req, res) => {
      res.sendStatus(200);
    });
    const response = await request(app).post('/chat');
    expect(response.status).toBe(401);
  });
});
