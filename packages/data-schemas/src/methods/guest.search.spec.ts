import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { SchemaWithMeiliMethods } from '~/models/plugins/mongoMeili';
import type { IConversation, IMessage } from '~/types';
import { runAsSystem } from '~/config/tenantContext';
import { createGuestMethods } from './guest';
import { createModels } from '~/models';

interface IndexedHistory {
  conversationId: string;
  messageId?: string;
  user: string;
  title?: string;
  text?: string;
}

const mockIndexes = new Map<string, Map<string, IndexedHistory>>();

jest.mock('meilisearch', () => ({
  MeiliSearch: jest.fn().mockImplementation(() => ({
    index: (uid: string) => {
      const documents = mockIndexes.get(uid) ?? new Map<string, IndexedHistory>();
      mockIndexes.set(uid, documents);
      const upsert = async (items: IndexedHistory[]) => {
        for (const item of items) {
          documents.set(item.messageId ?? item.conversationId, { ...item });
        }
        return { taskUid: 1 };
      };
      return {
        uid,
        getRawInfo: async () => ({}),
        updateSettings: async () => ({}),
        addDocuments: upsert,
        addDocumentsInBatches: upsert,
        updateDocuments: upsert,
        deleteDocument: async (id: string) => documents.delete(id),
        deleteDocuments: async (ids: string[]) => ids.forEach((id) => documents.delete(id)),
        getDocument: async (id: string) => documents.get(id),
        getDocuments: async () => ({ results: [...documents.values()] }),
        search: async (_query: string, params: { filter: string }) => ({
          hits: [...documents.values()].filter((item) => params.filter === `user = "${item.user}"`),
        }),
      };
    },
  })),
}));

let mongoServer: MongoMemoryServer;
const previousEnv = {
  SEARCH: process.env.SEARCH,
  MEILI_HOST: process.env.MEILI_HOST,
  MEILI_MASTER_KEY: process.env.MEILI_MASTER_KEY,
};

beforeAll(async () => {
  process.env.SEARCH = 'true';
  process.env.MEILI_HOST = 'http://index-stub.invalid';
  process.env.MEILI_MASTER_KEY = 'guest-test-key';
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value == null) delete process.env[key];
    else process.env[key] = value;
  }
});

it('makes migrated conversations and messages searchable by the account without changing dates', async () => {
  await runAsSystem(async () => {
    const models = createModels(mongoose);
    const methods = createGuestMethods(mongoose);
    const tenantId = 'guest-index-tenant';
    const guest = await models.User.create({
      email: 'search-guest@guest.invalid',
      provider: 'anonymous',
      role: 'GUEST',
      guestExpiresAt: new Date(Date.now() + 3600000),
      tenantId,
    });
    const target = await models.User.create({
      email: 'search-target@example.invalid',
      provider: 'local',
      role: 'USER',
      tenantId,
    });
    const date = new Date('2026-01-02');
    await models.Conversation.create({
      conversationId: 'search-conversation',
      title: 'migration marker',
      endpoint: 'openAI',
      user: guest._id.toString(),
      isTemporary: false,
      tenantId,
      createdAt: date,
      updatedAt: date,
    });
    await models.Message.create({
      messageId: 'search-message',
      conversationId: 'search-conversation',
      text: 'migration marker',
      user: guest._id.toString(),
      isTemporary: false,
      tenantId,
      createdAt: date,
      updatedAt: date,
    });
    expect(mockIndexes.get('convos')?.get('search-conversation')?.user).toBe(guest._id.toString());
    expect(await methods.migrateGuestData(guest._id, target._id)).toBe(true);

    for (const model of [models.Conversation, models.Message]) {
      const result = await (model as SchemaWithMeiliMethods).meiliSearch('marker', {
        filter: `user = "${target._id}"`,
      });
      expect(result.hits).toHaveLength(1);
      const migrated = await model
        .findOne({ user: target._id.toString() })
        .lean<IConversation | IMessage>();
      expect(migrated?.createdAt).toEqual(date);
      expect(migrated?.updatedAt).toEqual(date);
    }
  });
});
