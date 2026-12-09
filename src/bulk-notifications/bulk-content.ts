import { BadRequestException } from '@nestjs/common';
import { isIP } from 'node:net';
import { isUUID } from 'class-validator';

export type BulkContent = {
  email: { subject: string; text: string; link: string | null } | null;
  sms: { text: string; link: string | null } | null;
  photoId: string | null;
  photoForPhone?: true;
};

function invalid() {
  return new BadRequestException({ code: 'INVALID_CONTENT', message: 'Check the notification text, HTTPS links and photo.' });
}

function fields(value: unknown, allowed: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) throw invalid();
  return value as Record<string, unknown>;
}

// Links are displayed to the reader. Neither previews nor the simulator fetch them.
function safeLink(value: unknown): string | null {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || value.length > 2048 || !/^https:\/\//i.test(value) || /[\s\\<>\u0000-\u001f\u007f]/u.test(value)) throw invalid();
  let url: URL;
  try { url = new URL(value); } catch { throw invalid(); }
  const host = url.hostname;
  if (url.username || url.password || url.port || isIP(host) || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*$/i.test(host) ||
    /(?:^|\.)(?:localhost|local|internal|lan|home|arpa|onion)$/i.test(host)) throw invalid();
  return url.href;
}

function plain(value: unknown, limit: number, complete: boolean, singleLine = false): string {
  if (value == null && !complete) return '';
  if (typeof value !== 'string') throw invalid();
  const text = value.trim();
  if (text.length > limit || (complete && !text) || (singleLine && /[\r\n]/u.test(value)) ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(value) ||
    /<\/?[a-z][\w:-]*(?:\s[^<>]*|\/?)>/iu.test(text) || /\b(?:data|file|javascript|vbscript):\S/iu.test(text)) throw invalid();
  for (const match of text.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>]+/giu)) {
    safeLink(match[0].replace(/[.,;!?)}\]]+$/gu, ''));
  }
  return text;
}

export function normalizeBulkContent(value: unknown, complete: boolean): BulkContent {
  const input = fields(value, ['email', 'sms', 'photoId', 'photoForPhone']);
  const email = input.email == null ? null : fields(input.email, ['subject', 'text', 'link']);
  const sms = input.sms == null ? null : fields(input.sms, ['text', 'link']);
  if (complete && !email && !sms) throw invalid();
  if (input.photoId != null && (typeof input.photoId !== 'string' || !isUUID(input.photoId, '4'))) throw invalid();
  if (input.photoForPhone != null && typeof input.photoForPhone !== 'boolean') throw invalid();
  const phonePhoto = !!(sms && input.photoId && input.photoForPhone === true);
  return {
    email: email && { subject: plain(email.subject, 180, complete, true), text: plain(email.text, 8000, complete), link: safeLink(email.link) },
    sms: sms && { text: plain(sms.text, 1600, complete), link: safeLink(sms.link) },
    photoId: email || phonePhoto ? (input.photoId as string ?? null) : null,
    ...(phonePhoto ? { photoForPhone: true } : {}),
  };
}

export function markBulkTest(content: BulkContent): BulkContent {
  return {
    email: content.email && { ...content.email, subject: '[PRUEBA] ' + content.email.subject, text: '[PRUEBA] ' + content.email.text },
    sms: content.sms && { ...content.sms, text: '[PRUEBA] ' + content.sms.text },
    photoId: content.photoId,
    ...(content.photoForPhone ? { photoForPhone: true } : {}),
  };
}
