import { Injectable, Logger } from '@nestjs/common';

const API_BASE = 'https://api.telegram.org';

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
      if (!response.ok) {
        this.logger.warn(`Telegram send failed: ${response.status}`);
      }
    } catch (error) {
      this.logger.warn(
        `Telegram send error: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
