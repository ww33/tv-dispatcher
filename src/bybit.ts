import { RestClientV5, WebsocketClient } from 'bybit-api';
import { gridEngine } from './grid';
import {console_log} from "./logger";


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
        console_log(`🔌 Bybit WebSocket подключён (${wsKey})`);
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
    bybitWs.on('reconnected', async ({ wsKey }) => {
        console_log(`🔄 Bybit WebSocket переподключён (${wsKey}), проверяем пропущенные тейки...`);
        await gridEngine.healMissingTakeProfits();
    })
}
let apiQueue: Promise<unknown> = Promise.resolve();
const API_DELAY_MS = 180; // ~5.5 запросов в секунду — комфортно для Bybit

export function enqueueBybit<T>(task: () => Promise<T>): Promise<T> {
    const next = apiQueue.then(async () => {
        const result = await task();
        await new Promise((resolve) => setTimeout(resolve, API_DELAY_MS));
        return result;
    });

    // Не даём ошибке в одной задаче сломать всю цепочку очереди
    apiQueue = next.catch(() => {});
    return next;
}
