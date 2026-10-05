import { guestAccessMiddleware } from './access';
import type { Request, Response, NextFunction } from 'express';

function request(method: string, path: string, body = {}) {
  const req = Object.assign({} as Request, {
    method,
    originalUrl: path,
    body,
    user: { role: 'GUEST', provider: 'anonymous' },
  });
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  const next = jest.fn();
  guestAccessMiddleware(req as Request, res as unknown as Response, next as NextFunction);
  return { res, next };
}

describe('guest API access', () => {
  it.each([
    '/api/agents/chat/steer',
    '/api/agents/chat/steer/cancel',
    '/api/agents/chat/steer/arm',
  ])('rejects unmetered in-run messages at %s', (path) => {
    expect(request('POST', path).res.status).toHaveBeenCalledWith(403);
  });
  it.each([
    { addedConvo: { model: 'gpt-5.5' } },
    { manualSkills: ['shared-skill'] },
    { ephemeralAgent: { skills: true } },
    { ephemeralAgent: { artifacts: 'code' } },
  ])('refuses advanced generation payload %s', (body) => {
    expect(request('POST', '/api/agents/chat/openAI', body).res.status).toHaveBeenCalledWith(403);
  });
  it.each([
    '/api/files',
    '/api/api-keys',
    '/api/agents',
    '/api/agents/agent_saved',
    '/api/projects',
    '/api/user/plugins',
    '/api/roles/USER',
  ])('rejects persistent functionality at %s', (path) => {
    const { res, next } = request('GET', path);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it.each([
    '/api/user',
    '/api/config',
    '/api/models',
    '/api/endpoints',
    '/api/billing/entitlements',
    '/api/roles/GUEST',
    '/api/convos',
    '/api/messages',
  ])('permits basic chat dependency %s', (path) => {
    expect(request('GET', path).next).toHaveBeenCalled();
  });

  it('permits plain ephemeral chat but rejects tools, files and saved agents', () => {
    expect(
      request('POST', '/api/agents/chat/openAI', { model: 'gpt-5.4-nano' }).next,
    ).toHaveBeenCalled();
    for (const body of [
      { agent_id: 'agent_saved' },
      { files: ['file'] },
      { ephemeralAgent: { web_search: true } },
    ]) {
      expect(request('POST', '/api/agents/chat/openAI', body).res.status).toHaveBeenCalledWith(403);
    }
  });

  it('rejects forked conversations and preserves the streaming protocol endpoints', () => {
    expect(request('POST', '/api/convos/fork').res.status).toHaveBeenCalledWith(403);
    expect(request('GET', '/api/agents/chat/stream/stream-id').next).toHaveBeenCalled();
    expect(request('POST', '/api/agents/chat/abort').next).toHaveBeenCalled();
  });
});
