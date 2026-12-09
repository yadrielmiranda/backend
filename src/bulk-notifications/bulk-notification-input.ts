import { BadRequestException } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { BulkAudience, BulkChannel, BulkPurpose, parseBulkAudience } from './bulk-audience';
import { BulkContent, normalizeBulkContent } from './bulk-content';

export type NotificationDraft = {
  title: string; labelId: number | null; purpose: BulkPurpose | null; audience: BulkAudience; content: BulkContent;
};

export function invalid(code: string): never {
  throw new BadRequestException({ code, message: code });
}

export function fields(value: unknown, allowed: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) invalid('INVALID_FIELDS');
  return value as Record<string, unknown>;
}

export function uuid(value: unknown) {
  if (typeof value !== 'string' || !isUUID(value, '4')) invalid('INVALID_ID');
  return value.toLowerCase();
}

export function integer(value: unknown, minimum: number) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > 2147483647)
    invalid('INVALID_NUMBER');
  return value;
}

export function labelName(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 80 || /[<>\p{C}]/u.test(value))
    invalid('INVALID_LABEL');
  return value.trim().normalize('NFC');
}

export function requiredPurpose(value: unknown): BulkPurpose {
  if (value !== 'SERVICE' && value !== 'PROMOTION') invalid('PURPOSE_REQUIRED');
  return value;
}

export function channels(content: BulkContent): BulkChannel[] {
  const enabled: BulkChannel[] = [];
  if (content.email) enabled.push('EMAIL');
  if (content.sms) enabled.push('SMS');
  return enabled;
}

export function displayChannels(content: BulkContent, archivedSharedPhoto = false) {
  return channels(content).map(channel => channel === 'SMS' && (content.photoForPhone === true || archivedSharedPhoto) && content.photoId ? 'MMS' : channel);
}

export function draftInput(value: unknown, complete = false): NotificationDraft {
  const raw = fields(value, ['title', 'labelId', 'purpose', 'audience', 'content']);
  if (typeof raw.title !== 'string' || raw.title.trim().length > 160 || /[<>\p{C}]/u.test(raw.title)) invalid('INVALID_TITLE');
  const title = raw.title.trim();
  const purpose = raw.purpose == null && !complete ? null : requiredPurpose(raw.purpose);
  const labelId = raw.labelId == null ? null : integer(raw.labelId, 1);
  const audience = parseBulkAudience(raw.audience);
  if (complete && !title) invalid('TITLE_REQUIRED');
  if (complete && !Object.values(audience).some(group => group.mode === 'ALL' || group.userIds.length)) invalid('AUDIENCE_REQUIRED');
  return { title, labelId, purpose, audience, content: normalizeBulkContent(raw.content, complete) };
}
