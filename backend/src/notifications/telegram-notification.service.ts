import { Injectable, Logger } from '@nestjs/common';

const API_BASE = 'https://api.telegram.org';
const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [1500, 3000];

/** Escape dynamic text before it goes into an HTML-formatted Telegram message. */
export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

@Injectable()
export class TelegramNotificationService {
  private readonly logger = new Logger(TelegramNotificationService.name);

  private get token(): string {
    return process.env.TELEGRAM_BOT_TOKEN ?? '';
  }

  private get chatId(): string {
    return process.env.TELEGRAM_CHAT_ID ?? '';
  }

  get enabled(): boolean {
    return this.token.length > 0 && this.chatId.length > 0;
  }

  async send(message: string): Promise<void> {
    if (!this.enabled) return;
    let lastError = '';
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt - 1]));
      }
      try {
        const response = await fetch(`${API_BASE}/bot${this.token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: this.chatId,
            text: message,
            parse_mode: 'HTML',
          }),
        });
        if (response.ok) return;
        lastError = `Telegram send failed: ${response.status}`;
        // Retry transient failures (rate limit / server errors) only.
        if (response.status !== 429 && response.status < 500) break;
      } catch (error) {
        lastError = `Telegram send error: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    this.logger.warn(lastError);
  }
}
