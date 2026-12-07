import { RestClientV5, WebsocketClient } from 'bybit-api';
import { gridEngine } from './grid';

const apiKey = process.env.BYBIT_API_KEY ?? '';
const apiSecret = process.env.BYBIT_API_SECRET ?? '';
const isDemo = process.env.BYBIT_DEMO !== 'false'; // по умолчанию true

// 1. REST-клиент для запросов и выставления ордеров
export const bybitRest = new RestClientV5({
    key: apiKey,
    secret: apiSecret,
    demoTrading: isDemo,
});

// 2. Приватный WebSocket для мгновенного отслеживания сделок и ордеров
export const bybitWs = new WebsocketClient({
    key: apiKey,
    secret: apiSecret,
    market: 'v5',
    demoTrading: isDemo,
});

export  function initBybitWs(): void {
    // Подписываемся на обновления ордеров и фактических исполнений (сделок)
    bybitWs.subscribeV5(['order', 'execution'], 'linear');

    bybitWs.on('open', ({ wsKey }) => {
        console.log(`🔌 Bybit WebSocket подключён (${wsKey})`);
    });

    bybitWs.on('update', async (msg) => {
        const time = new Date().toLocaleTimeString('ru-RU');

        if (msg.topic === 'order' && Array.isArray(msg.data)) {
            for (const ord of msg.data) {
                await gridEngine.handleOrderUpdate(ord);
                // console.log(
                //     `[${time}] 📋 Ордер ${ord.symbol} | ${ord.side} | Статус: ${ord.orderStatus} | Цена: ${ord.price} | ID: ${ord.orderLinkId || '—'}`
                // );
            }
        }
    });

    bybitWs.on('exception', (err) => {
        console.error('❌ Ошибка Bybit WebSocket:', err);
    });
}
