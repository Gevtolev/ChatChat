import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { IUser } from '~/types';
import { _resetStrictCache } from '~/models/plugins/tenantIsolation';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { createModels } from '~/models';
import { createGuestMethods } from './guest';
import { createMethods } from './index';

let mongoServer: MongoMemoryServer;
let models: ReturnType<typeof createModels>;
let methods: ReturnType<typeof createGuestMethods>;

const tenantId = 'guest-tenant';
const inTenant = <T>(callback: () => Promise<T>) => tenantStorage.run({ tenantId }, callback);

it('continues cleanup and rotates bounded batches past a blocked source', async () => {
  await inTenant(async () => {
    const blocked = await createUser({ guestExpiresAt: new Date(0) });
    const next = await createUser({ guestExpiresAt: new Date(1) });
    const drain = async (guest: IUser) => {
      if (guest._id.toString() === blocked._id.toString()) throw new Error('Blocked writer');
    };
    expect(await methods.sweepExpiredGuests(1, drain)).toBe(0);
    expect(await models.User.findById(blocked._id)).not.toBeNull();
    expect(await methods.sweepExpiredGuests(1, drain)).toBe(1);
    expect(await models.User.findById(next._id)).toBeNull();
  });
});

it('continues recovering claims after a blocked source within the same batch', async () => {
  await inTenant(async () => {
    const target = await createUser({ provider: 'local', role: 'USER' });
    const blocked = await createUser({ guestExpiresAt: new Date(0), guestClaimedBy: target._id });
    const next = await createUser({ guestExpiresAt: new Date(0), guestClaimedBy: target._id });
    const drain = async (guest: IUser) => {
      if (guest._id.toString() === blocked._id.toString()) throw new Error('Blocked writer');
    };
    expect(await methods.recoverClaimedGuests(100, drain)).toBe(1);
    expect(await models.User.findById(blocked._id)).not.toBeNull();
    expect(await models.User.findById(next._id)).toBeNull();
  });
});

async function createUser(overrides: Partial<IUser> = {}) {
  return models.User.create({
    email: `${new mongoose.Types.ObjectId()}@guest.invalid`,
    provider: 'anonymous',
    role: 'GUEST',
    guestExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    tenantId,
    ...overrides,
  });
}

async function createHistory(user: IUser, label: string) {
  const conversation = await models.Conversation.create({
    conversationId: `${label}-conversation`,
    title: label,
    endpoint: 'openAI',
    user: user._id.toString(),
    tenantId: user.tenantId,
  });
  await models.Message.create({
    messageId: `${label}-message`,
    conversationId: conversation.conversationId,
    text: label,
    user: user._id.toString(),
    tenantId: user.tenantId,
  });
  await models.Transaction.create({
    user: user._id,
    tokenType: 'completion',
    rawAmount: 10,
    conversationId: conversation.conversationId,
    tenantId: user.tenantId,
  });
  return conversation;
}

async function createAuxiliaryData(user: IUser, messagesUsed: number) {
  await models.Subscription.create({
    user_id: user._id,
    plan_code: messagesUsed === 3 ? 'free' : 'beta',
    status: 'active',
    source: 'system_default',
    current_period_start: new Date(0),
    current_period_end: new Date('2099-01-01'),
  });
  await models.Quota.create({
    user_id: user._id,
    period_start: new Date(0),
    messages_used: messagesUsed,
  });
  await models.Balance.create({ user: user._id, tokenCredits: 123, tenantId: user.tenantId });
  await models.Session.create({
    user: user._id,
    refreshTokenHash: `${user._id}-first`,
    expiration: new Date('2099-01-01'),
    tenantId: user.tenantId,
  });
  await models.Session.create({
    user: user._id,
    refreshTokenHash: `${user._id}-second`,
    expiration: new Date('2099-01-01'),
    tenantId: user.tenantId,
  });
  await models.Preset.create({
    presetId: `${user._id}-preset`,
    endpoint: 'openAI',
    user: user._id.toString(),
    tenantId: user.tenantId,
  });
  await models.ConversationTag.create({
    tag: `${user._id}-tag`,
    user: user._id.toString(),
    tenantId: user.tenantId,
  });
  await models.MemoryEntry.create({
    userId: user._id,
    key: 'preference',
    value: 'original',
    tenantId: user.tenantId,
  });
  await models.Token.create({
    userId: user._id,
    token: 'original',
    expiresAt: new Date('2099-01-01'),
    tenantId: user.tenantId,
  });
  await models.Key.create({
    userId: user._id,
    name: 'original',
    value: 'original',
    tenantId: user.tenantId,
  });
  await models.PluginAuth.create({
    userId: user._id.toString(),
    authField: 'original',
    value: 'original',
    tenantId: user.tenantId,
  });
}

async function auxiliaryCounts(userId: mongoose.Types.ObjectId) {
  return Promise.all([
    models.Subscription.countDocuments({ user_id: userId }),
    models.Quota.countDocuments({ user_id: userId }),
    models.Balance.countDocuments({ user: userId }),
    models.Session.countDocuments({ user: userId }),
    models.Preset.countDocuments({ user: userId.toString() }),
    models.ConversationTag.countDocuments({ user: userId.toString() }),
    models.MemoryEntry.countDocuments({ userId }),
    models.Token.countDocuments({ userId }),
    models.Key.countDocuments({ userId }),
    models.PluginAuth.countDocuments({ userId: userId.toString() }),
  ]);
}

beforeAll(async () => {
  process.env.TENANT_ISOLATION_STRICT = 'true';
  _resetStrictCache();
  mongoServer = await MongoMemoryServer.create({
    instance: { args: ['--setParameter', 'enableTestCommands=1'] },
  });
  await mongoose.connect(mongoServer.getUri());
  models = createModels(mongoose);
  methods = createGuestMethods(mongoose);
  await runAsSystem(async () => {
    await Promise.all(Object.values(models).map((model) => model.init()));
  });
});

beforeEach(async () => {
  await runAsSystem(async () => {
    await Promise.all(Object.keys(models).map((name) => mongoose.models[name].deleteMany({})));
  });
});

afterAll(async () => {
  delete process.env.TENANT_ISOLATION_STRICT;
  _resetStrictCache();
  await mongoose.disconnect();
  await mongoServer?.stop();
});

describe('guest lifecycle methods', () => {
  it('exposes the guest lifecycle through the shared database factory', () => {
    const methods = createMethods(mongoose);

    expect(methods).toHaveProperty('getGuestUser');
    expect(methods).toHaveProperty('migrateGuestData');
    expect(methods).toHaveProperty('sweepExpiredGuests');
    expect(methods).toHaveProperty('deleteGuestData');
    expect(methods).toHaveProperty('recoverClaimedGuests');
    expect(methods).toHaveProperty('acquireGuestRequest');
    expect(methods).toHaveProperty('releaseGuestRequest');
    expect(methods).toHaveProperty('waitForGuestRequests');
  });

  it('only resolves live, unclaimed guest identities within the current tenant', async () => {
    await inTenant(async () => {
      const live = await createUser();
      const expired = await createUser({ guestExpiresAt: new Date(0) });
      const claimed = await createUser({ guestClaimedBy: new mongoose.Types.ObjectId() });
      const cleaning = await createUser({ guestCleanupStartedAt: new Date() });
      const local = await createUser({ provider: 'local', role: 'USER' });
      const oldAnonymous = await createUser({ role: 'USER', guestExpiresAt: undefined });

      expect((await methods.getGuestUser(live._id))?._id.toString()).toBe(live._id.toString());
      expect(live.expiresAt).toBeUndefined();
      expect(await methods.getGuestUser(expired._id)).toBeNull();
      expect(await methods.getGuestUser(claimed._id)).toBeNull();
      expect(await methods.getGuestUser(cleaning._id)).toBeNull();
      expect(await methods.getGuestUser(local._id)).toBeNull();
      expect(await methods.getGuestUser(oldAnonymous._id)).toBeNull();
      expect(await methods.getGuestUser('invalid')).toBeNull();

      await tenantStorage.run({ tenantId: 'other-tenant' }, async () => {
        expect(await methods.getGuestUser(live._id)).toBeNull();
      });
    });
  });

  it('migrates history and costs while leaving all existing account records untouched', async () => {
    await inTenant(async () => {
      const guest = await createUser();
      const target = await createUser({
        provider: 'local',
        role: 'USER',
        guestExpiresAt: undefined,
      });
      await createHistory(guest, 'guest');
      await createHistory(target, 'account');
      await createAuxiliaryData(guest, 3);
      await createAuxiliaryData(target, 1);
      const targetBefore = await models.User.findById(target._id).lean();
      const targetQuota = await models.Quota.findOne({ user_id: target._id }).lean();
      const targetSubscription = await models.Subscription.findOne({ user_id: target._id }).lean();

      expect(await methods.migrateGuestData(guest._id, target._id)).toBe(true);

      expect(await models.User.findById(guest._id)).toBeNull();
      expect(await models.User.findById(target._id).lean()).toEqual(targetBefore);
      expect(await models.Conversation.countDocuments({ user: target._id.toString() })).toBe(2);
      expect(await models.Message.countDocuments({ user: target._id.toString() })).toBe(2);
      expect(await models.Transaction.countDocuments({ user: target._id })).toBe(2);
      expect(await auxiliaryCounts(guest._id)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
      expect(await auxiliaryCounts(target._id)).toEqual([1, 1, 1, 2, 1, 1, 1, 1, 1, 1]);
      expect(await models.Quota.findOne({ user_id: target._id }).lean()).toEqual(targetQuota);
      expect(await models.Subscription.findOne({ user_id: target._id }).lean()).toEqual(
        targetSubscription,
      );
      expect(await methods.migrateGuestData(guest._id, target._id)).toBe(false);
      expect(await models.Conversation.countDocuments({ user: target._id.toString() })).toBe(2);
    });
  });

  it('rejects incompatible source and target identities before claiming or moving data', async () => {
    await runAsSystem(async () => {
      const guest = await createUser();
      const target = await createUser({
        provider: 'local',
        role: 'USER',
        guestExpiresAt: undefined,
      });
      const otherTenant = await createUser({ provider: 'local', role: 'USER', tenantId: 'other' });
      const anonymousTarget = await createUser();
      const expired = await createUser({ guestExpiresAt: new Date(0) });
      const cleaning = await createUser({ guestCleanupStartedAt: new Date() });
      await createHistory(guest, 'guest');

      expect(await methods.migrateGuestData(guest._id, otherTenant._id)).toBe(false);
      expect(await methods.migrateGuestData(guest._id, anonymousTarget._id)).toBe(false);
      expect(await methods.migrateGuestData(guest._id, guest._id)).toBe(false);
      expect(await methods.migrateGuestData(guest._id, new mongoose.Types.ObjectId())).toBe(false);
      expect(await methods.migrateGuestData(target._id, anonymousTarget._id)).toBe(false);
      expect(await methods.migrateGuestData(expired._id, target._id)).toBe(false);
      expect(await methods.migrateGuestData(cleaning._id, target._id)).toBe(false);
      expect(await methods.migrateGuestData('invalid', target._id)).toBe(false);
      expect((await models.User.findById(guest._id))?.guestClaimedBy).toBeUndefined();
      expect(await models.Conversation.countDocuments({ user: guest._id.toString() })).toBe(1);
    });
  });

  it('permits only one target to claim concurrently and makes same-target retries harmless', async () => {
    await inTenant(async () => {
      const guest = await createUser();
      const first = await createUser({ provider: 'local', role: 'USER' });
      const second = await createUser({ provider: 'google', role: 'USER' });
      await createHistory(guest, 'guest');

      const claims = await Promise.all([
        methods.migrateGuestData(guest._id, first._id),
        methods.migrateGuestData(guest._id, second._id),
      ]);

      expect(claims.filter(Boolean)).toHaveLength(1);
      const winner = claims[0] ? first : second;
      const loser = claims[0] ? second : first;
      expect(await models.Message.countDocuments({ user: winner._id.toString() })).toBe(1);
      expect(await models.Message.countDocuments({ user: loser._id.toString() })).toBe(0);
      expect(await models.Transaction.countDocuments({ user: winner._id })).toBe(1);
      expect(await methods.migrateGuestData(guest._id, winner._id)).toBe(false);
    });
  });

  it('resumes a partial migration for the original target after the guest expires', async () => {
    await inTenant(async () => {
      const target = await createUser({ provider: 'local', role: 'USER' });
      const another = await createUser({ provider: 'local', role: 'USER' });
      const guest = await createUser({
        guestExpiresAt: new Date(0),
        guestClaimedBy: target._id,
      });
      await createHistory(guest, 'guest');
      await models.Conversation.updateMany(
        { user: guest._id.toString() },
        { user: target._id.toString() },
      );
      expect(await methods.sweepExpiredGuests()).toBe(0);
      expect(await methods.migrateGuestData(guest._id, another._id)).toBe(false);

      await Promise.all([
        methods.migrateGuestData(guest._id, target._id),
        methods.migrateGuestData(guest._id, target._id),
      ]);

      expect(await models.User.findById(guest._id)).toBeNull();
      expect(await models.Conversation.countDocuments({ user: target._id.toString() })).toBe(1);
      expect(await models.Message.countDocuments({ user: target._id.toString() })).toBe(1);
      expect(await models.Transaction.countDocuments({ user: target._id })).toBe(1);
    });
  });

  it('recovers an expired claimed source without any session into its original account', async () => {
    await runAsSystem(async () => {
      const target = await createUser({
        provider: 'local',
        role: 'USER',
        guestExpiresAt: undefined,
      });
      const guest = await createUser({ guestExpiresAt: new Date(0), guestClaimedBy: target._id });
      await createHistory(guest, 'guest');
      await createHistory(target, 'account');
      await createAuxiliaryData(guest, 3);
      await createAuxiliaryData(target, 1);
      await models.Session.deleteMany({ user: guest._id });
      const targetBefore = await models.User.findById(target._id).lean();
      let drained = false;

      expect(
        await methods.recoverClaimedGuests(100, async (claimed) => {
          expect(claimed._id.toString()).toBe(guest._id.toString());
          expect(claimed.guestClaimedBy?.toString()).toBe(target._id.toString());
          expect(claimed.tenantId).toBe(tenantId);
          drained = true;
        }),
      ).toBe(1);

      expect(drained).toBe(true);
      expect(await models.User.findById(guest._id)).toBeNull();
      expect(await models.User.findById(target._id).lean()).toEqual(targetBefore);
      expect(await models.Conversation.countDocuments({ user: target._id.toString() })).toBe(2);
      expect(await models.Message.countDocuments({ user: target._id.toString() })).toBe(2);
      expect(await models.Transaction.countDocuments({ user: target._id })).toBe(2);
      expect(await auxiliaryCounts(guest._id)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
      expect(await auxiliaryCounts(target._id)).toEqual([1, 1, 1, 2, 1, 1, 1, 1, 1, 1]);
      expect(await methods.recoverClaimedGuests()).toBe(0);
    });
  });

  it('retains claimed sources for missing, cross-tenant, and anonymous targets', async () => {
    await runAsSystem(async () => {
      const otherTenant = await createUser({ provider: 'local', role: 'USER', tenantId: 'other' });
      const anonymous = await createUser();
      const sources = await Promise.all([
        createUser({ guestExpiresAt: new Date(0), guestClaimedBy: new mongoose.Types.ObjectId() }),
        createUser({ guestExpiresAt: new Date(0), guestClaimedBy: otherTenant._id }),
        createUser({ guestExpiresAt: new Date(0), guestClaimedBy: anonymous._id }),
      ]);
      for (let index = 0; index < sources.length; index++) {
        await createHistory(sources[index], `retained-${index}`);
      }

      expect(await methods.recoverClaimedGuests()).toBe(0);

      for (const source of sources) {
        expect(await models.User.findById(source._id)).not.toBeNull();
        expect(await models.Message.countDocuments({ user: source._id.toString() })).toBe(1);
      }
      expect(await models.Message.countDocuments({ user: otherTenant._id.toString() })).toBe(0);
      expect(await models.Message.countDocuments({ user: anonymous._id.toString() })).toBe(0);
    });
  });

  it('bounds claim recovery and skips unexpired or cleanup-locked sources', async () => {
    await inTenant(async () => {
      const target = await createUser({ provider: 'local', role: 'USER' });
      const first = await createUser({ guestExpiresAt: new Date(0), guestClaimedBy: target._id });
      const second = await createUser({ guestExpiresAt: new Date(0), guestClaimedBy: target._id });
      const live = await createUser({ guestClaimedBy: target._id });
      const cleaning = await createUser({
        guestExpiresAt: new Date(0),
        guestClaimedBy: target._id,
        guestCleanupStartedAt: new Date(),
      });
      expect(await methods.recoverClaimedGuests(0)).toBe(0);
      expect(await methods.recoverClaimedGuests(1)).toBe(1);
      expect(await models.User.countDocuments({ _id: { $in: [first._id, second._id] } })).toBe(1);
      expect(await methods.recoverClaimedGuests(1)).toBe(1);
      expect(await models.User.findById(live._id)).not.toBeNull();
      expect(await models.User.findById(cleaning._id)).not.toBeNull();
    });
  });

  it('keeps a failed recovered claim retryable without deleting history', async () => {
    await inTenant(async () => {
      const target = await createUser({ provider: 'local', role: 'USER' });
      const guest = await createUser({ guestExpiresAt: new Date(0), guestClaimedBy: target._id });
      await createHistory(guest, 'guest');

      expect(
        await methods.recoverClaimedGuests(100, async () => {
          throw new Error('recovery drain failed');
        }),
      ).toBe(0);
      expect(await methods.recoverClaimedGuests()).toBe(0);

      expect(await models.User.findById(guest._id)).not.toBeNull();
      expect(await models.Message.countDocuments({ user: guest._id.toString() })).toBe(1);
      expect(await methods.recoverClaimedGuests()).toBe(1);
      expect(await models.Message.countDocuments({ user: target._id.toString() })).toBe(1);
    });
  });

  it('claims before draining an active generation and moves its final persisted message', async () => {
    await inTenant(async () => {
      const guest = await createUser();
      const target = await createUser({ provider: 'local', role: 'USER' });
      await createHistory(guest, 'guest');
      const drain = async () => {
        expect(await methods.getGuestUser(guest._id)).toBeNull();
        await models.Message.create({
          messageId: 'drained-message',
          conversationId: 'guest-conversation',
          user: guest._id.toString(),
          text: 'final stream write',
          tenantId,
        });
      };

      expect(await methods.migrateGuestData(guest._id, target._id, drain)).toBe(true);

      expect(await models.Message.countDocuments({ user: target._id.toString() })).toBe(2);
      expect(await models.Message.countDocuments({ user: guest._id.toString() })).toBe(0);
    });
  });

  it('retains the claimed source if generation draining fails and drains again on retry', async () => {
    await inTenant(async () => {
      const guest = await createUser();
      const target = await createUser({ provider: 'local', role: 'USER' });
      await createHistory(guest, 'guest');

      await expect(
        methods.migrateGuestData(guest._id, target._id, async () => {
          throw new Error('drain failed');
        }),
      ).rejects.toThrow('drain failed');

      expect((await models.User.findById(guest._id))?.guestClaimedBy?.toString()).toBe(
        target._id.toString(),
      );
      expect(await models.Message.countDocuments({ user: guest._id.toString() })).toBe(1);
      let drained = false;
      expect(
        await methods.migrateGuestData(guest._id, target._id, async () => {
          drained = true;
        }),
      ).toBe(true);
      expect(drained).toBe(true);
      expect(await models.User.findById(guest._id)).toBeNull();
    });
  });

  it('deletes expired guest data and retries interrupted cleanup without touching live accounts', async () => {
    await inTenant(async () => {
      const expired = await createUser({ guestExpiresAt: new Date(0) });
      const interrupted = await createUser({
        guestExpiresAt: new Date(0),
        guestCleanupStartedAt: new Date('2026-01-01'),
      });
      const live = await createUser();
      const local = await createUser({
        provider: 'local',
        role: 'USER',
        guestExpiresAt: new Date(0),
      });
      for (const [user, label] of [
        [expired, 'expired'],
        [interrupted, 'interrupted'],
        [live, 'live'],
        [local, 'local'],
      ] as const) {
        await createHistory(user, label);
        await createAuxiliaryData(user, 3);
      }

      expect(await methods.sweepExpiredGuests()).toBe(2);

      for (const user of [expired, interrupted]) {
        expect(await models.User.findById(user._id)).toBeNull();
        expect(await models.Conversation.countDocuments({ user: user._id.toString() })).toBe(0);
        expect(await models.Message.countDocuments({ user: user._id.toString() })).toBe(0);
        expect(await models.Transaction.countDocuments({ user: user._id })).toBe(0);
        expect(await auxiliaryCounts(user._id)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
      }
      expect(await models.User.findById(live._id)).not.toBeNull();
      expect(await models.User.findById(local._id)).not.toBeNull();
      expect(await auxiliaryCounts(live._id)).toEqual([1, 1, 1, 2, 1, 1, 1, 1, 1, 1]);
      expect(await auxiliaryCounts(local._id)).toEqual([1, 1, 1, 2, 1, 1, 1, 1, 1, 1]);
      expect(await methods.sweepExpiredGuests()).toBe(0);
    });
  });

  it('removes forbidden feature records from an expired identity without changing other users', async () => {
    await inTenant(async () => {
      const guest = await createUser({ guestExpiresAt: new Date(0) });
      const target = await createUser({ provider: 'local', role: 'USER' });
      for (const user of [guest, target]) {
        await models.File.create({
          user: user._id,
          file_id: `${user._id}-file`,
          bytes: 1,
          filename: 'file',
          filepath: 'test/file',
          type: 'text/plain',
          tenantId,
        });
        await models.ChatProject.create({ user: user._id.toString(), name: 'project', tenantId });
        await models.SharedLink.create({
          user: user._id.toString(),
          conversationId: 'convo',
          tenantId,
        });
        await models.ToolCall.create({
          user: user._id,
          conversationId: 'convo',
          messageId: 'message',
          toolId: 'tool',
          tenantId,
        });
      }

      expect(await methods.sweepExpiredGuests()).toBe(1);

      for (const model of [models.File, models.ChatProject, models.SharedLink, models.ToolCall]) {
        expect(await model.countDocuments({ user: guest._id.toString() })).toBe(0);
        expect(await model.countDocuments({ user: target._id.toString() })).toBe(1);
      }
    });
  });

  it('keeps the source claimed after a failed migration and retries only to its original target', async () => {
    await inTenant(async () => {
      const guest = await createUser();
      const target = await createUser({ provider: 'local', role: 'USER' });
      const another = await createUser({ provider: 'local', role: 'USER' });
      await createHistory(guest, 'conflict');
      const targetConflict = await models.Conversation.create({
        conversationId: 'conflict-conversation',
        endpoint: 'openAI',
        user: target._id.toString(),
        tenantId,
      });

      await expect(methods.migrateGuestData(guest._id, target._id)).rejects.toThrow();

      expect((await models.User.findById(guest._id))?.guestClaimedBy?.toString()).toBe(
        target._id.toString(),
      );
      expect(await methods.migrateGuestData(guest._id, another._id)).toBe(false);
      expect(await methods.deleteGuestData(guest._id)).toBe(false);
      await models.Conversation.deleteOne({ _id: targetConflict._id });
      expect(await methods.migrateGuestData(guest._id, target._id)).toBe(true);
      expect(await models.User.findById(guest._id)).toBeNull();
      expect(await models.Message.countDocuments({ user: target._id.toString() })).toBe(1);
    });
  });

  it('preserves the identity after a database cleanup error and retries the locked cleanup', async () => {
    await inTenant(async () => {
      const guest = await createUser({ guestExpiresAt: new Date(0) });
      const target = await createUser({ provider: 'local', role: 'USER' });
      await createHistory(guest, 'guest');
      await createAuxiliaryData(guest, 3);
      await mongoose.connection.db!.admin().command({
        configureFailPoint: 'failCommand',
        mode: { times: 1 },
        data: { failCommands: ['delete'], errorCode: 2 },
      });

      expect(await methods.sweepExpiredGuests()).toBe(0);
      expect(await methods.sweepExpiredGuests()).toBe(0);

      const source = await models.User.findById(guest._id);
      expect(source).not.toBeNull();
      expect(source?.guestCleanupStartedAt).toBeDefined();
      expect(await methods.migrateGuestData(guest._id, target._id)).toBe(false);
      expect(await methods.sweepExpiredGuests()).toBe(1);
      expect(await models.User.findById(guest._id)).toBeNull();
      expect(await auxiliaryCounts(guest._id)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    });
  });

  it('allows only one cleanup worker to delete a claimed batch', async () => {
    await inTenant(async () => {
      const guest = await createUser({ guestExpiresAt: new Date(0) });
      await createHistory(guest, 'guest');
      const results = await Promise.all([
        methods.sweepExpiredGuests(),
        methods.sweepExpiredGuests(),
      ]);

      expect(results.reduce((sum, count) => sum + count, 0)).toBe(1);
      expect(await models.User.findById(guest._id)).toBeNull();
    });
  });

  it('locks cleanup before draining an active generation and deletes its final source writes', async () => {
    await inTenant(async () => {
      const guest = await createUser({ guestExpiresAt: new Date(0) });
      await createHistory(guest, 'guest');
      let drained = false;
      const drain = async (claimed: IUser) => {
        expect(claimed._id.toString()).toBe(guest._id.toString());
        expect(claimed.tenantId).toBe(tenantId);
        expect(claimed.guestCleanupStartedAt).toBeDefined();
        expect(await models.User.findById(guest._id)).not.toBeNull();
        expect(await models.Message.countDocuments({ user: guest._id.toString() })).toBe(1);
        await models.Message.create({
          messageId: 'drained-cleanup-message',
          conversationId: 'guest-conversation',
          user: guest._id.toString(),
          text: 'last persisted message',
          tenantId,
        });
        drained = true;
      };

      expect(await methods.sweepExpiredGuests(100, drain)).toBe(1);

      expect(drained).toBe(true);
      expect(await models.User.findById(guest._id)).toBeNull();
      expect(await models.Message.countDocuments({ user: guest._id.toString() })).toBe(0);
    });
  });

  it('retains all source records when cleanup draining fails and retries the cleanup barrier', async () => {
    await inTenant(async () => {
      const guest = await createUser({ guestExpiresAt: new Date(0) });
      await createHistory(guest, 'guest');
      await createAuxiliaryData(guest, 3);

      expect(
        await methods.sweepExpiredGuests(100, async () => {
          throw new Error('cleanup drain failed');
        }),
      ).toBe(0);
      expect(await methods.sweepExpiredGuests()).toBe(0);

      expect((await models.User.findById(guest._id))?.guestCleanupStartedAt).toBeDefined();
      expect(await models.Conversation.countDocuments({ user: guest._id.toString() })).toBe(1);
      expect(await models.Message.countDocuments({ user: guest._id.toString() })).toBe(1);
      expect(await auxiliaryCounts(guest._id)).toEqual([1, 1, 1, 2, 1, 1, 1, 1, 1, 1]);
      let drained = false;
      expect(
        await methods.sweepExpiredGuests(100, async () => {
          drained = true;
        }),
      ).toBe(1);
      expect(drained).toBe(true);
      expect(await models.User.findById(guest._id)).toBeNull();
    });
  });

  it('makes live guest claiming and issuance rollback mutually exclusive', async () => {
    await inTenant(async () => {
      const guest = await createUser();
      const target = await createUser({ provider: 'local', role: 'USER' });
      await createHistory(guest, 'guest');

      const [migrated, deleted] = await Promise.all([
        methods.migrateGuestData(guest._id, target._id),
        methods.deleteGuestData(guest._id),
      ]);

      expect([migrated, deleted].filter(Boolean)).toHaveLength(1);
      expect(await models.User.findById(guest._id)).toBeNull();
      expect(await models.Conversation.countDocuments({ user: target._id.toString() })).toBe(
        migrated ? 1 : 0,
      );
      expect(await models.Message.countDocuments({ user: target._id.toString() })).toBe(
        migrated ? 1 : 0,
      );
    });
  });

  it('honors bounded sweeps and keeps claim and cleanup mutually exclusive', async () => {
    await inTenant(async () => {
      const expired = await createUser({ guestExpiresAt: new Date(0) });
      const second = await createUser({ guestExpiresAt: new Date(0) });
      const target = await createUser({ provider: 'local', role: 'USER' });
      await createHistory(expired, 'expired');
      await createHistory(second, 'second');

      expect(await methods.sweepExpiredGuests(0)).toBe(0);
      const [migrated, cleaned] = await Promise.all([
        methods.migrateGuestData(expired._id, target._id),
        methods.sweepExpiredGuests(1),
      ]);

      expect(migrated).toBe(false);
      expect(cleaned).toBe(1);
      expect(await models.User.countDocuments({ provider: 'anonymous' })).toBe(1);
      expect(await models.Conversation.countDocuments({ user: target._id.toString() })).toBe(0);
      expect(await methods.sweepExpiredGuests(1)).toBe(1);
    });
  });

  it('rolls back issuance by deleting only an unclaimed guest and all sessions', async () => {
    await inTenant(async () => {
      const guest = await createUser();
      const target = await createUser({ provider: 'local', role: 'USER' });
      const claimed = await createUser({ guestClaimedBy: target._id });
      await createAuxiliaryData(guest, 3);
      await createAuxiliaryData(target, 1);

      expect(await methods.deleteGuestData(target._id)).toBe(false);
      expect(await methods.deleteGuestData(claimed._id)).toBe(false);
      expect(await methods.deleteGuestData(guest._id)).toBe(true);
      expect(await models.User.findById(guest._id)).toBeNull();
      expect(await auxiliaryCounts(guest._id)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
      expect(await auxiliaryCounts(target._id)).toEqual([1, 1, 1, 2, 1, 1, 1, 1, 1, 1]);
    });
  });

  it('admits unique active request ids only for a live, unclaimed guest', async () => {
    await inTenant(async () => {
      const guest = await createUser();
      const target = await createUser({ provider: 'local', role: 'USER' });
      const expired = await createUser({ guestExpiresAt: new Date(0) });
      const cleaning = await createUser({ guestCleanupStartedAt: new Date() });
      const claimed = await createUser({ guestClaimedBy: target._id });

      expect(await methods.acquireGuestRequest(guest._id, 'request-first')).toBe(true);
      expect(await methods.acquireGuestRequest(guest._id, 'request-first')).toBe(true);
      expect(await methods.acquireGuestRequest(guest._id, 'request-second')).toBe(true);
      expect((await models.User.findById(guest._id))?.guestActiveRequests).toEqual([
        'request-first',
        'request-second',
      ]);
      expect(await methods.acquireGuestRequest(expired._id, 'request')).toBe(false);
      expect(await methods.acquireGuestRequest(cleaning._id, 'request')).toBe(false);
      expect(await methods.acquireGuestRequest(claimed._id, 'request')).toBe(false);
      expect(await methods.acquireGuestRequest(target._id, 'request')).toBe(false);
      expect(await methods.acquireGuestRequest('invalid', 'request')).toBe(false);
      expect(await methods.acquireGuestRequest(guest._id, '')).toBe(false);
    });
  });

  it('rejects new request admission once the migration claim wins', async () => {
    await inTenant(async () => {
      const guest = await createUser();
      const target = await createUser({ provider: 'local', role: 'USER' });
      let claimed: (() => void) | undefined;
      const claimStarted = new Promise<void>((resolve) => {
        claimed = resolve;
      });
      let finish: (() => void) | undefined;
      const canFinish = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const migrating = methods.migrateGuestData(guest._id, target._id, async () => {
        claimed?.();
        await canFinish;
      });
      await claimStarted;

      expect(await methods.acquireGuestRequest(guest._id, 'late-request')).toBe(false);
      expect(await models.User.findById(guest._id)).not.toBeNull();
      finish?.();
      expect(await migrating).toBe(true);
    });
  });

  it('waits for an admitted request to persist its last message before migration', async () => {
    await inTenant(async () => {
      const guest = await createUser();
      const target = await createUser({ provider: 'local', role: 'USER' });
      await createHistory(guest, 'guest');
      expect(await methods.acquireGuestRequest(guest._id, 'active-request')).toBe(true);
      let claimed: (() => void) | undefined;
      const claimStarted = new Promise<void>((resolve) => {
        claimed = resolve;
      });
      const migrating = methods.migrateGuestData(guest._id, target._id, async () => {
        claimed?.();
        await methods.waitForGuestRequests(guest._id, 1000);
      });
      await claimStarted;

      expect(await models.User.findById(guest._id)).not.toBeNull();
      expect(await methods.acquireGuestRequest(guest._id, 'late-request')).toBe(false);
      await models.Message.create({
        messageId: 'last-request-message',
        conversationId: 'guest-conversation',
        text: 'last durable write',
        user: guest._id.toString(),
        tenantId,
      });
      expect(await methods.releaseGuestRequest(guest._id, 'active-request')).toBe(true);
      expect(await methods.releaseGuestRequest(guest._id, 'active-request')).toBe(false);
      expect(await migrating).toBe(true);
      expect(await models.Message.countDocuments({ user: target._id.toString() })).toBe(2);
      expect(await models.Message.countDocuments({ user: guest._id.toString() })).toBe(0);
    });
  });

  it('orders concurrent request admission and migration without deleting an admitted writer', async () => {
    await inTenant(async () => {
      const guest = await createUser();
      const target = await createUser({ provider: 'local', role: 'USER' });
      let claimed: (() => void) | undefined;
      const claimStarted = new Promise<void>((resolve) => {
        claimed = resolve;
      });
      const acquiring = methods.acquireGuestRequest(guest._id, 'racing-request');
      const migrating = methods.migrateGuestData(guest._id, target._id, async () => {
        claimed?.();
        await methods.waitForGuestRequests(guest._id, 1000);
      });
      await claimStarted;
      const admitted = await acquiring;

      if (admitted) {
        expect(await models.User.findById(guest._id)).not.toBeNull();
        expect((await models.User.findById(guest._id))?.guestActiveRequests).toEqual([
          'racing-request',
        ]);
        await methods.releaseGuestRequest(guest._id, 'racing-request');
      }
      expect(await migrating).toBe(true);
      expect(await methods.acquireGuestRequest(guest._id, 'after-migration')).toBe(false);
    });
  });

  it('retains the claimed source and request ids after the wait deadline elapses', async () => {
    await inTenant(async () => {
      const guest = await createUser();
      const target = await createUser({ provider: 'local', role: 'USER' });
      await createHistory(guest, 'guest');
      expect(await methods.acquireGuestRequest(guest._id, 'crashed-request')).toBe(true);

      await expect(
        methods.migrateGuestData(guest._id, target._id, () =>
          methods.waitForGuestRequests(guest._id, 20),
        ),
      ).rejects.toThrow();

      const retained = await models.User.findById(guest._id);
      expect(retained?.guestClaimedBy?.toString()).toBe(target._id.toString());
      expect(retained?.guestActiveRequests).toEqual(['crashed-request']);
      expect(await models.Message.countDocuments({ user: guest._id.toString() })).toBe(1);
      expect(await models.Message.countDocuments({ user: target._id.toString() })).toBe(0);
      expect(await methods.releaseGuestRequest(guest._id, 'crashed-request')).toBe(true);
      expect(
        await methods.migrateGuestData(guest._id, target._id, () =>
          methods.waitForGuestRequests(guest._id, 20),
        ),
      ).toBe(true);
    });
  });

  it('keeps cleanup-locked history after a request wait timeout without clearing the request', async () => {
    await inTenant(async () => {
      const guest = await createUser();
      await createHistory(guest, 'guest');
      expect(await methods.acquireGuestRequest(guest._id, 'active-request')).toBe(true);
      await models.User.updateOne({ _id: guest._id }, { $set: { guestExpiresAt: new Date(0) } });

      expect(
        await methods.sweepExpiredGuests(100, (source) =>
          methods.waitForGuestRequests(source._id, 20),
        ),
      ).toBe(0);
      expect(await methods.sweepExpiredGuests()).toBe(0);

      const retained = await models.User.findById(guest._id);
      expect(retained?.guestCleanupStartedAt).toBeDefined();
      expect(retained?.guestActiveRequests).toEqual(['active-request']);
      expect(await models.Message.countDocuments({ user: guest._id.toString() })).toBe(1);
      expect(await methods.acquireGuestRequest(guest._id, 'late-request')).toBe(false);
      expect(await methods.releaseGuestRequest(guest._id, 'active-request')).toBe(true);
      expect(await methods.sweepExpiredGuests()).toBe(1);
    });
  });
});
