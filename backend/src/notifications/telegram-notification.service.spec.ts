import { Logger } from '@nestjs/common';
import { escapeHtml, TelegramNotificationService } from './telegram-notification.service.js';

describe('escapeHtml', () => {
  it('escapes &, < and >', () => {
    expect(escapeHtml('a & b < c > d')).toBe('a &amp; b &lt; c &gt; d');
  });
});

describe('TelegramNotificationService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('is a graceful no-op when the token/chat id are missing', async () => {
    vi.stubEnv('TELEGRAM_BOT_TOKEN', '');
    vi.stubEnv('TELEGRAM_CHAT_ID', '');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const service = new TelegramNotificationService();

    await service.send('test');

    expect(service.enabled).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts an HTML message to the Telegram Bot API', async () => {
    vi.stubEnv('TELEGRAM_BOT_TOKEN', 'TOKEN');
    vi.stubEnv('TELEGRAM_CHAT_ID', '123');
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchMock);
    const service = new TelegramNotificationService();

    await service.send('<b>Привет</b>');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.telegram.org/botTOKEN/sendMessage');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      chat_id: '123',
      text: '<b>Привет</b>',
      parse_mode: 'HTML',
    });
  });

  it('retries a network error up to 3 attempts and warns', async () => {
    vi.useFakeTimers();
    try {
      vi.stubEnv('TELEGRAM_BOT_TOKEN', 'TOKEN');
      vi.stubEnv('TELEGRAM_CHAT_ID', '123');
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
      const fetchMock = vi.fn().mockRejectedValue(new Error('fetch failed'));
      vi.stubGlobal('fetch', fetchMock);
      const service = new TelegramNotificationService();

      const pending = service.send('x');
      await vi.runAllTimersAsync();
      await pending;

      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(warn).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a 5xx response and succeeds', async () => {
    vi.useFakeTimers();
    try {
      vi.stubEnv('TELEGRAM_BOT_TOKEN', 'TOKEN');
      vi.stubEnv('TELEGRAM_CHAT_ID', '123');
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({ ok: false, status: 503 })
        .mockResolvedValueOnce({ ok: true, status: 200 });
      vi.stubGlobal('fetch', fetchMock);
      const service = new TelegramNotificationService();

      const pending = service.send('x');
      await vi.runAllTimersAsync();
      await pending;

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry a non-retryable 4xx response', async () => {
    vi.stubEnv('TELEGRAM_BOT_TOKEN', 'TOKEN');
    vi.stubEnv('TELEGRAM_CHAT_ID', '123');
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 400 });
    vi.stubGlobal('fetch', fetchMock);
    const service = new TelegramNotificationService();

    await service.send('x');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalled();
  });
});
