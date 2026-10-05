import { GenerationJobManager } from '~/stream/GenerationJobManager';
import type { SerializableJobData } from '~/stream/interfaces/IJobStore';

export interface GuestGenerationMigrationDeps {
  waitForGuestRequests: (userId: string) => Promise<void>;
  listGuestConversationIds: (
    userId: string,
    tenantId: string | undefined,
    cursor?: string,
  ) => Promise<{ conversationIds: string[]; nextCursor?: string }>;
}

export async function prepareGuestGenerationMigration(
  guestId: string,
  tenantId: string | undefined,
  deps: GuestGenerationMigrationDeps,
): Promise<void> {
  const store = GenerationJobManager.getJobStore();
  const ownsJob = (job: SerializableJobData | null): job is SerializableJobData =>
    job?.userId === guestId && (job.tenantId ?? undefined) === (tenantId ?? undefined);
  const ids = await GenerationJobManager.getActiveJobIdsForUser(guestId, tenantId);
  await Promise.all(
    ids.map(async (id) => {
      const job = await store.getJob(id);
      if (ownsJob(job)) {
        await GenerationJobManager.abortJob(id, { expectedCreatedAt: job.createdAt });
      }
    }),
  );
  await deps.waitForGuestRequests(guestId);

  let cursor: string | undefined;
  do {
    const page = await deps.listGuestConversationIds(guestId, tenantId, cursor);
    for (const id of page.conversationIds) {
      const job = await store.getJob(id);
      if (!ownsJob(job)) continue;
      if (['running', 'requires_action'].includes(job.status)) {
        throw new Error('Guest generation is still active after request drain');
      }
      await store.deleteJob(id, job.createdAt);
    }
    cursor = page.nextCursor;
  } while (cursor != null);
}
