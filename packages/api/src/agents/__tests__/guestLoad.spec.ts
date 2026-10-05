import { loadEphemeralAgent } from '../load';
import type { LoadAgentDeps, LoadAgentParams } from '../load';

describe('guest ephemeral agent', () => {
  it.each([{ memory: true }, { artifacts: 'code' }])(
    'refuses advanced model specifications %s',
    async (feature) => {
      const req = {
        user: { id: 'guest', role: 'GUEST', provider: 'anonymous' },
        config: {
          modelSpecs: {
            list: [{ name: 'advanced', preset: { model: 'gpt-5.4-nano' }, ...feature }],
          },
        },
      } as LoadAgentParams['req'];
      await expect(
        loadEphemeralAgent(
          { req, spec: 'advanced', endpoint: 'openAI' },
          { getAgent: jest.fn(), getMCPServerTools: jest.fn() },
        ),
      ).rejects.toThrow('feature_not_available');
    },
  );
  it('refuses tools embedded in a model specification before loading MCP', async () => {
    const deps: LoadAgentDeps = { getAgent: jest.fn(), getMCPServerTools: jest.fn() };
    const req = {
      user: { id: 'guest', role: 'GUEST', provider: 'anonymous' },
      config: {
        modelSpecs: {
          list: [{ name: 'tool-model', preset: { model: 'gpt-5.4-nano' }, mcpServers: ['server'] }],
        },
      },
    } as LoadAgentParams['req'];
    await expect(
      loadEphemeralAgent({ req, spec: 'tool-model', endpoint: 'openAI' }, deps),
    ).rejects.toThrow('feature_not_available');
    expect(deps.getMCPServerTools).not.toHaveBeenCalled();
  });
});
