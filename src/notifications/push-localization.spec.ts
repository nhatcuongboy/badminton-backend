import { localizePush, storedPushText } from './push-localization';

describe('push localization counts', () => {
  it.each([
    ['rental_series_created', 'Có yêu cầu đặt cố định 4 buổi cần xử lý.'],
    ['rental_series_approved', '4 buổi đã được duyệt.'],
    ['rental_series_cancelled', '4 buổi còn lại đã được huỷ.'],
  ])('%s shows a count sent as text or as a number', (action, expected) => {
    expect(storedPushText({ action, count: '4' }).message).toBe(expected);
    expect(storedPushText({ action, count: 4 }).message).toBe(expected);
  });

  it('fills the count in the locale of the device', () => {
    const data = { action: 'rental_series_approved', count: '4' };
    const push = (locale: 'en' | 'zh') =>
      localizePush({ title: '', message: '', data }, locale).message;

    expect(push('en')).toBe('4 sessions were approved.');
    expect(push('zh')).toBe('已批准 4 场。');
  });
});
