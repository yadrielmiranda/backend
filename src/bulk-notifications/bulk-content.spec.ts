import { markBulkTest, normalizeBulkContent } from './bulk-content';

const sms = (text: string, link: string | null = null) => ({ sms: { text, link } });

describe('notification content', () => {
  it('stores incomplete draft text and requires complete messages for review', () => {
    expect(normalizeBulkContent({}, false)).toEqual({ email: null, sms: null, photoId: null });
    expect(() => normalizeBulkContent({}, true)).toThrow();
    expect(() => normalizeBulkContent({ email: { subject: 'Hours' } }, true)).toThrow();
    expect(() => normalizeBulkContent({ email: { subject: 'Two\nlines', text: 'Hours' } }, true)).toThrow();
  });
  it('uses literal text and optionally a public HTTPS link', () => {
    expect(normalizeBulkContent(sms('Hours: 9 < 10', 'https://example.org/hours'), true).sms)
      .toEqual({ text: 'Hours: 9 < 10', link: 'https://example.org/hours' });
    for (const link of ['http://example.org', 'file:///photo.jpg', 'https://127.0.0.1/a', 'https://server.local/a', '/private']) {
      expect(() => normalizeBulkContent(sms('Hours', link), true)).toThrow();
    }
    expect(() => normalizeBulkContent(sms('See http://example.org/'), true)).toThrow();
    expect(() => normalizeBulkContent(sms('<b>Hours</b>'), true)).toThrow();
    expect(() => normalizeBulkContent({ ...sms('Hours'), photoId: 'https://example.org/photo.jpg' }, true)).toThrow();
  });
  it('keeps existing email photos private to email unless phone media is explicitly selected', () => {
    const photoId = 'a37e3f4c-1912-406a-b0df-40a7083b3622';
    expect(normalizeBulkContent({ ...sms('Hours'), photoId }, true).photoId).toBeNull();
    const next = normalizeBulkContent({ ...sms('Hours'), photoId, photoForPhone: true }, true);
    expect(next).toMatchObject({ photoId, photoForPhone: true });
    expect(markBulkTest(next)).toMatchObject({ photoId, photoForPhone: true, sms: { text: '[PRUEBA] Hours' } });
    expect(() => normalizeBulkContent({ ...sms('Hours'), photoId, photoForPhone: 'true' }, true)).toThrow();
  });
  it('marks both channels for a self-test without editing the notification', () => {
    const content = normalizeBulkContent({ ...sms('Short'), email: { subject: 'Hours', text: 'Long version' } }, true);
    const marked = markBulkTest(content);
    expect(marked.email?.subject).toBe('[PRUEBA] Hours');
    expect(marked.email?.text).toBe('[PRUEBA] Long version');
    expect(marked.sms?.text).toBe('[PRUEBA] Short');
    expect(content.sms?.text).toBe('Short');
    expect(content.email?.text).toBe('Long version');
  });
});
