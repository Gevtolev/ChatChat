import { SystemRoles, isEphemeralAgentId } from 'librechat-data-provider';
import type { RequestHandler } from 'express';
import type { ServerRequest } from '~/types/http';

const READ_PATHS = new Set([
  '/api/user',
  '/api/user/settings',
  '/api/user/terms',
  '/api/config',
  '/api/endpoints',
  '/api/models',
  '/api/billing/entitlements',
  '/api/roles/GUEST',
  '/api/banner',
  '/api/agents/chat/active',
]);
const POST_PATHS = new Set([
  '/api/auth/logout',
  '/api/user/terms/accept',
  '/api/convos/gen_title',
  '/api/convos/update',
  '/api/agents/chat/abort',
]);

type GuestChatBody = {
  agent_id?: string;
  addedConvo?: object;
  manualSkills?: ReadonlyArray<string>;
  files?: ReadonlyArray<object | string>;
  attachments?: ReadonlyArray<object | string>;
  tools?: ReadonlyArray<string>;
  ephemeralAgent?: {
    mcp?: ReadonlyArray<string>;
    execute_code?: boolean;
    file_search?: boolean;
    web_search?: boolean;
    memory?: boolean;
    skills?: boolean;
    artifacts?: string;
  };
};

/** Allow only the API surface needed by a visitor's own basic chat. */
export const guestAccessMiddleware: RequestHandler = (req, res, next) => {
  const user = (req as ServerRequest).user;
  if (user?.role !== SystemRoles.GUEST && user?.provider !== 'anonymous') {
    return next();
  }

  const path = (req.originalUrl ?? '').split('?')[0].replace(/\/$/, '');
  const readsChat =
    req.method === 'GET' &&
    (READ_PATHS.has(path) ||
      /^\/api\/(convos|messages)(\/[^/]+){0,2}$/.test(path) ||
      /^\/api\/agents\/chat\/(stream|status)\/[^/]+$/.test(path));
  const postsChat =
    req.method === 'POST' && (POST_PATHS.has(path) || /^\/api\/agents\/chat(\/[^/]+)?$/.test(path));
  const deletesChat = req.method === 'DELETE' && path === '/api/convos';
  const body: GuestChatBody = req.body ?? {};
  const agent = body.ephemeralAgent;
  const hasTools =
    !isEphemeralAgentId(body.agent_id) ||
    body.addedConvo != null ||
    (body.manualSkills?.length ?? 0) > 0 ||
    (body.files?.length ?? 0) > 0 ||
    (body.attachments?.length ?? 0) > 0 ||
    (body.tools?.length ?? 0) > 0 ||
    (agent?.mcp?.length ?? 0) > 0 ||
    agent?.execute_code === true ||
    agent?.file_search === true ||
    agent?.web_search === true ||
    agent?.memory === true ||
    agent?.skills === true ||
    !!agent?.artifacts;
  if (
    (!readsChat && !postsChat && !deletesChat) ||
    hasTools ||
    /^\/api\/agents\/chat\/steer(?:\/|$)/.test(path)
  ) {
    res.status(403).json({ message: 'Sign in to use this feature', code: 'login_required' });
    return;
  }
  next();
};
