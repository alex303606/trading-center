import { Logger } from '@nestjs/common';
import { TelegramNotificationService } from './telegram-notification.service.js';

describe('TelegramNotificationService', () => {
  afterEach(() => {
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

  it('logs a warning and does not throw on a network error', async () => {
    vi.stubEnv('TELEGRAM_BOT_TOKEN', 'TOKEN');
    vi.stubEnv('TELEGRAM_CHAT_ID', '123');
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));
    const service = new TelegramNotificationService();

    await expect(service.send('x')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });

  it('logs a warning on a non-OK response', async () => {
    vi.stubEnv('TELEGRAM_BOT_TOKEN', 'TOKEN');
    vi.stubEnv('TELEGRAM_CHAT_ID', '123');
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 400 }));
    const service = new TelegramNotificationService();

    await service.send('x');
    expect(warn).toHaveBeenCalled();
  });
});
