import { bybitRest, enqueueBybit } from './bybit';
import { instruments } from './instruments';
import {console_log} from "./logger";

export class CloseMarket {
    // Запоминаем последний установленный стоп по каждой монете, чтобы не спамить API
    private lastStops = new Map<string, number>();

    /**
     * Выставляет страховочный биржевой стоп-лосс на всю позицию (MarkPrice)
     * с отступом 1.5 шага за Уровнем 10.
     */
    public async setEmergencyStop(
        symbol: string,
        dir: 1 | -1,
        level10Price: number,
        step: number
    ): Promise<void> {
        if (!level10Price || level10Price <= 0 || !step || step <= 0) return;

        // В лонге стоп на 1.5 шага ниже Уровня 10; в шорте — на 1.5 шага выше Уровня 10
        const rawSl = dir === 1 ? level10Price - step * 1.5 : level10Price + step * 1.5;
        const prevSl = this.lastStops.get(symbol);

        // Зона нечувствительности: не двигаем стоп, если сдвиг меньше 20% от шага сетки
        if (prevSl !== undefined && Math.abs(prevSl - rawSl) <= step * 0.2) {
            return;
        }

        const slPriceStr = await instruments.formatPrice(symbol, rawSl);
        const formattedSlNum = Number(slPriceStr);

        if (prevSl !== undefined && prevSl === formattedSlNum) {
            return;
        }

        const res = await enqueueBybit(() =>
            bybitRest.setTradingStop({
                category: 'linear',
                symbol,
                stopLoss: slPriceStr,
                slTriggerBy: 'MarkPrice',
                tpslMode: 'Full',
                positionIdx: 0,
            })
        );

        if (res.retCode === 0) {
            this.lastStops.set(symbol, formattedSlNum);
            console_log(`🛡️ [${symbol}] Страховочный стоп (MarkPrice) установлен @ ${slPriceStr}`);
        } else if (res.retCode === 34040) {
            // Код 34040: такой стоп уже стоит на бирже
            this.lastStops.set(symbol, formattedSlNum);
        } else if (res.retCode === 10001) {
            // Код 10001: позиция на бирже уже нулевая (закрылась ранее) — молча сбрасываем кэш
            this.clearStopCache(symbol);
        } else {
            console.error(`❌ [${symbol}] Ошибка установки стопа (${res.retCode}): ${res.retMsg}`);
        }
    }

    /**
     * Сбрасывает кэш стопа (вызываем при полном закрытии позиции)
     */
    public clearStopCache(symbol: string): void {
        this.lastStops.delete(symbol);
    }

    /**
     * Закрывает весь текущий остаток позиции по рынку (reduceOnly)
     */
    public async closeAllMarket(symbol: string): Promise<boolean> {
        const posRes = await enqueueBybit(() =>
            bybitRest.getPositionInfo({ category: 'linear', symbol })
        );

        const pos = posRes.result?.list?.find((p) => Number(p.size) > 0);
        if (!pos) {
            this.clearStopCache(symbol);
            return false;
        }

        const closeSide: 'Buy' | 'Sell' = pos.side === 'Buy' ? 'Sell' : 'Buy';
        const res = await enqueueBybit(() =>
            bybitRest.submitOrder({
                category: 'linear',
                symbol,
                side: closeSide,
                orderType: 'Market',
                qty: pos.size,
                reduceOnly: true,
                positionIdx: 0,
            })
        );

        if (res.retCode === 0) {
            this.clearStopCache(symbol);
            console_log(`💥 [${symbol}] Позиция ${pos.size} закрыта по рынку`);
            return true;
        } else {
            console.error(`❌ [${symbol}] Ошибка рыночного закрытия (${res.retCode}): ${res.retMsg}`);
            return false;
        }
    }
}

export const closeMarket = new CloseMarket();