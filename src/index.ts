import 'dotenv/config'; // Загружаем .env до инициализации других модулей
import express, { Request, Response } from 'express';
import { position } from './position';
import { initBybitWs } from './bybit';
import { instruments } from './instruments';
import { gridEngine } from './grid';

const app = express();
const PORT = 3000;

app.use(express.json());
app.use(express.text());

//position.update();


// Проверка работы туннеля из браузера (GET)
app.get(['/', '/webhook'], (req: Request, res: Response) => {
    const time = new Date().toLocaleTimeString('ru-RU');
    console.log(`[${time}] 🌐 Проверка из браузера (${req.path})`);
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
app.post('/webhook', async (req: Request, res: Response) => {
    const time = new Date().toLocaleTimeString('ru-RU');
    //console.log(`\n[${time}] 📩 Получен алерт от TradingView:`);
    console.dir(req.body, { depth: null, colors: true });

    //position.checkScore(req.body);
    await gridEngine.handleWebhook(req.body);
    res.status(200).send('OK');
});
// Просмотр состояния всех активных сеток, уровней и ждущих лимиток (GET)
app.get('/grids', (req: Request, res: Response) => {
    const grids = gridEngine.getAllGrids();
    res.status(200).json({
        count: grids.length,
        updatedAt: new Date().toLocaleTimeString('ru-RU'),
        grids,
    });
});

app.listen(PORT, async () => {
    console.log(`🚀 Сервер запущен на http://localhost:${PORT}`);
    console.log(`📡 Жду вебхуки на эндпоинт /webhook`);
    //console.log(`📊 Список позиций доступен на http://localhost:${PORT}/positions`);
    console.log(`🕸 Состояние сеток доступно на http://localhost:${PORT}/grids`);
    await gridEngine.restoreFromExchange();
    initBybitWs();

    // Внутри app.listen(...) временно для теста:
    //instruments.formatPrice('1000PEPEUSDT', 0.002854321).then((p) => console.log('Тест цены PEPE:', p));
    //instruments.calcQty('1000PEPEUSDT', 50, 0.0036).then((q) => console.log('Тест лота PEPE на $50:', q));

});
