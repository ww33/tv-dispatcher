import 'dotenv/config'; // Загружаем .env до инициализации других модулей
import express, { Request, Response } from 'express';
import { position } from './position';
import { initBybitWs } from './bybit';
import { gridEngine } from './grid';
import {console_log} from "./logger";

const app = express();
const PORT = 80;

app.use(express.json());
app.use(express.text());

const API_SECRET_KEY = process.env.API_SECRET_KEY ?? '';

app.use((req: Request, res: Response, next) => {
    if (API_SECRET_KEY && req.query.key !== API_SECRET_KEY) {
        res.status(403).send('⛔ Доступ запрещён');
        return;
    }
    next();
});


// Проверка работы туннеля из браузера (GET)
app.get(['/', '/webhook'], (req: Request, res: Response) => {
    const time = new Date().toLocaleTimeString('ru-RU');
    console_log(`[${time}] 🌐 Проверка из браузера (${req.path})`);
    res.status(200).send(`✅ Туннель работает! Локальный сервер на связи (${time})`);
});

// Просмотр текущих отслеживаемых позиций и их score (GET)
app.get('/positions', (req: Request, res: Response) => {
    const currentPositions = position.getAll();
    res.status(200).json({
        count: currentPositions.length,
        updatedAt: new Date().toLocaleTimeString('ru-RU'),
        positions: currentPositions,
    });
});

// Приём алертов от TradingView (POST)
// app.post('/webhook', async (req: Request, res: Response) => {
//     console_log(`📩 Вебхук: ${req.body?.event} | ${req.body?.symbol} | can_enter=${req.body?.can_enter}`);
//     await gridEngine.handleWebhook(req.body);
//     res.status(200).send('OK');
// });
app.post('/webhook', (req: Request, res: Response) => {
    //console_log(`📩 Вебхук: ${req.body?.event} | ${req.body?.symbol} | can_enter=${req.body?.can_enter}`);

    // Отвечаем TradingView сразу за 1 мс, чтобы не ловить таймауты на туннелях и очереди Bybit
    res.status(200).send('OK');

    gridEngine.handleWebhook(req.body).catch((err) => {
        console.error('❌ Ошибка обработки вебхука:', err);
    });
});
app.get('/grids', (req: Request, res: Response) => {
    const grids = gridEngine.getAllGrids();
    const pnlMap = position.getPnlMap();
    const updatedAt = new Date().toLocaleTimeString('ru-RU');

    if (req.query.format === 'json') {
        res.status(200).json({ count: grids.length, updatedAt, grids });
        return;
    }

    // Сортируем: монеты с наибольшим убытком всегда наверху таблицы
    const sortedGrids = [...grids].sort((a, b) => (pnlMap.get(a.symbol) ?? 0) - (pnlMap.get(b.symbol) ?? 0));

    const rowsHtml = sortedGrids
        .map((g) => {
            const openLevels = g.tranches.filter((t) => t.isOpen).map((t) => `L${t.level}`);
            const openBadge =
                openLevels.length > 0
                    ? `<span class="badge open">${openLevels.length}/12 (${openLevels.join(', ')})</span>`
                    : `<span class="muted">12</span>`;

            const pnl = pnlMap.get(g.symbol);
            const pnlClass = pnl === undefined ? 'muted' : pnl > 0 ? 'long' : pnl < 0 ? 'short' : 'muted';
            const pnlText = pnl === undefined ? '—' : `${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} $`;

            const entryText = g.activeEntry
                ? `<b>L${g.activeEntry.level}</b> @ ${g.activeEntry.price} <span class="muted">(${g.activeEntry.qty})</span>`
                : `<span class="muted">—</span>`;

            const slPrice = g.levels[14] ?? 0;
            const distToSl =
                g.lastPrice > 0 && slPrice > 0
                    ? (((g.lastPrice - slPrice) / g.lastPrice) * 100 * (g.dir === 'LONG' ? 1 : -1)).toFixed(2) + '%'
                    : '—';

            const dirClass = g.dir === 'LONG' ? 'long' : g.dir === 'SHORT' ? 'short' : 'muted';
            const modeText =
                Math.abs(g.state) === 2
                    ? `РАБОТА (${g.state})`
                    : Math.abs(g.state) === 1
                        ? `СУШКА (${g.state})`
                        : `СБРОС (${g.state})`;
            const stepText =
                g.step > 0 && g.lastPrice > 0
                    ? `${((g.step / g.lastPrice) * 100).toFixed(2)}%`
                    : '—';
            const weightBadge = g.weight > 1 ? ` <span>${'💰'.repeat(g.weight)}</span>` : '';


            return `
        <tr>
          <td><b>${g.symbol}</b>${weightBadge}</td>
          <td class="${dirClass}">${g.dir}</td>
          <td>${modeText}</td>
          <td>${g.canEnter ? '✅' : '⏸'}</td>
          <td>${g.lastPrice || '—'}</td>
          <td class="${pnlClass}"><b>${pnlText}</b></td>
          <td>${openBadge}</td>
          <td>${entryText}</td>
          <td>${stepText}</td>
          <td class="sl">${slPrice || '—'} <span class="muted">(${distToSl})</span></td>
        </tr>`;
        })
        .join('');

    const html = `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="refresh" content="10" />
  <title>Elastic Grid Monitor</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f141e; color: #e2e8f0; margin: 20px; }
    h2 { margin: 0 0 12px; font-size: 18px; color: #f8fafc; }
    .meta { color: #94a3b8; font-size: 13px; margin-bottom: 16px; }
    table { width: 100%; border-collapse: collapse; background: #161d2b; border-radius: 8px; overflow: hidden; font-size: 14px; }
    th, td { padding: 10px 12px; text-align: left; border-bottom: 1px solid #242f44; }
    th { background: #1c2536; color: #94a3b8; font-weight: 600; font-size: 12px; text-transform: uppercase; }
    tr:hover { background: #1e2738; }
    .long { color: #22c55e; font-weight: 600; }
    .short { color: #ef4444; font-weight: 600; }
    .sl { color: #fb923c; }
    .muted { color: #64748b; }
    .badge.open { background: #1d4ed8; color: #fff; padding: 2px 7px; border-radius: 4px; font-size: 12px; font-weight: 600; }
  </style>
</head>
<body>
  <h2>🕸 Elastic Grid Monitor (${grids.length} активных сеток)</h2>
  <div class="meta">Обновлено: <b>${updatedAt}</b> · Автообновление каждые 10 сек · <a href="/grids?format=json&key=${encodeURIComponent(API_SECRET_KEY)}" style="color:#38bdf8">JSON</a>
  <table>
    <thead>
      <tr>
        <th>Монета</th>
        <th>Направление</th>
        <th>Режим</th>
        <th>Набор</th>
        <th>Цена</th>
        <th>PnL ($)</th>
        <th>Открыто ступеней</th>
        <th>Ждущая лимитка</th>
        <th>Шаг сетки</th>
        <th>Уровень 15 (Стоп)</th>
      </tr>
    </thead>
    <tbody>${rowsHtml}</tbody>
  </table>
</body>
</html>`;

    res.status(200).type('html').send(html);
});

app.listen(PORT, async () => {
    console_log(`🚀 Сервер запущен на http://localhost:${PORT}`);
    console_log(`📡 Жду вебхуки на эндпоинт /webhook`);
    //console_log(`📊 Список позиций доступен на http://localhost:${PORT}/positions`);
    console_log(`🕸 Состояние сеток доступно на http://localhost:${PORT}/grids`);
    await gridEngine.restoreFromExchange();
    initBybitWs();

    position.update()
    // Внутри app.listen(...) временно для теста:
    //instruments.formatPrice('1000PEPEUSDT', 0.002854321).then((p) => console_log('Тест цены PEPE:', p));
    //instruments.calcQty('1000PEPEUSDT', 50, 0.0036).then((q) => console_log('Тест лота PEPE на $50:', q));

});
