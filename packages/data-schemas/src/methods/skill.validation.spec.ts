import mongoose from 'mongoose';
import { SKILL_BODY_MAX_LENGTH } from 'librechat-data-provider';
import { createSkillMethods } from './skill';

const methods = createSkillMethods(mongoose, {
  removeAllPermissions: async () => undefined,
  getSoleOwnedResourceIds: async () => [],
});

const oversizedBody = `---\nalways-apply: a${' '.repeat(SKILL_BODY_MAX_LENGTH)}b\n---`;

describe('Skill body validation order', () => {
  it('rejects an oversized body before parsing frontmatter on create', async () => {
    await expect(
      methods.createSkill({
        name: 'demo-skill',
        description: 'A small demo skill used in tests.',
        body: oversizedBody,
        author: new mongoose.Types.ObjectId(),
        authorName: 'Skill Owner',
      }),
    ).rejects.toMatchObject({
      code: 'SKILL_VALIDATION_FAILED',
      issues: [expect.objectContaining({ field: 'body', code: 'TOO_LONG' })],
    });
  });

  it('rejects an oversized body before parsing frontmatter on update', async () => {
    await expect(
      methods.updateSkill({
        id: new mongoose.Types.ObjectId().toString(),
        expectedVersion: 1,
        update: { body: oversizedBody },
      }),
    ).rejects.toMatchObject({
      code: 'SKILL_VALIDATION_FAILED',
      issues: [expect.objectContaining({ field: 'body', code: 'TOO_LONG' })],
    });
  });
});
