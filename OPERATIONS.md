# Шпаргалка по управлению Trading Control Center

## 1. Управление фоновыми процессами (PM2)
- Статус всех процессов: `pm2 status`
- Живые логи бота: `pm2 logs trading-api` (выход: `Ctrl + C`)
- Перезапуск после правки `.env`: `pm2 restart trading-api --update-env`
- Перезапуск фронтенда: `pm2 restart trading-ui`
- Проверка защиты от сна Mac: `pmset -g assertions | grep caffeinate`

## 2. Проверка базы данных и новостей (PostgreSQL)
- Последние 15 новостей и статус VETO:
  `psql -d trading_control -c 'SELECT to_char("publishedAt", '\''DD.MM HH24:MI'\'') AS time, criticality, round(sentiment::numeric, 2) AS sent, veto, tickers, left(headline, 70) AS headline FROM "MarketNews" ORDER BY "publishedAt" DESC LIMIT 15;'`
- Визуальный просмотр БД в браузере: `cd backend && npx prisma studio`

## 3. Проверка Telegram и ручной запуск цикла
- Тест связи в Telegram: `curl -s -X POST http://localhost:3000/api/dashboard/telegram/test`
- Ручной запуск торгового цикла: `curl -s -X POST http://localhost:3000/api/dashboard/cycle/trigger -H "Content-Type: application/json" -d '{}'`
- Веб-дашборд: http://localhost:4173

## 4. Переход с Testnet на реальный счёт Binance (Production)
1. Создать API-ключ на Binance.com (только Reading + Spot & Margin Trading, БЕЗ Withdrawals, с привязкой к IP).
2. В `backend/.env` обновить:
   - `BINANCE_API_KEY` и `BINANCE_API_SECRET`
   - `BINANCE_TESTNET=false`
   - `MIN_QUOTE_VOLUME_USDT=100000000`
3. Запустить скрипт очистки виртуальной истории и создания боевого аккаунта, затем выполнить `pm2 restart trading-api --update-env`.
