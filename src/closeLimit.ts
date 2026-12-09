import { bybitRest, enqueueBybit } from './bybit';
import { closeMarket } from './closeMarket';
import { instruments, InstrumentSpec } from './instruments';
import { console_log } from './logger';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class CloseLimit {
    private activeCloses = new Set<string>();

    public async closeAllLimit(symbol: string): Promise<void> {
        if (this.activeCloses.has(symbol)) return;
        this.activeCloses.add(symbol);

        try {
            const spec = await instruments.getSpec(symbol);
            const maxAttempts = 5;

            for (let attempt = 1; attempt <= maxAttempts; attempt++) {
                // 1. Отменяем старые ордера по монете перед новой попыткой
                await enqueueBybit(() => bybitRest.cancelAllOrders({ category: 'linear', symbol }));
                await sleep(400);

                // 2. Проверяем реальный остаток позиции на бирже
                const posRes = await enqueueBybit(() =>
                    bybitRest.getPositionInfo({ category: 'linear', symbol })
                );
                const pos = posRes.result?.list?.find((p) => Number(p.size) > 0);

                if (!pos) {
                    closeMarket.clearStopCache(symbol);
                    console_log(`✅ [CLOSE_LIMIT] ${symbol} полностью закрыт лимитками (попытка ${attempt})`);
                    return;
                }

                const totalQty = Number(pos.size);
                const closeSide: 'Buy' | 'Sell' = pos.side === 'Buy' ? 'Sell' : 'Buy';

                // 3. Получаем лучшие цены стакана одним REST-запросом
                const obRes = await enqueueBybit(() =>
                    bybitRest.getOrderbook({ category: 'linear', symbol, limit: 5 })
                );
                const bestBid = Number(obRes.result?.b?.[0]?.[0]);
                const bestAsk = Number(obRes.result?.a?.[0]?.[0]);

                if (!bestBid || !bestAsk) continue;

                const startPrice = closeSide === 'Sell' ? bestAsk : bestBid;
                const ladder = this.buildLadder(totalQty, startPrice, closeSide, spec);

                const orders = ladder.map((item, idx) => ({
                    symbol,
                    side: closeSide,
                    orderType: 'Limit' as const,
                    qty: item.qty,
                    price: item.price,
                    orderLinkId: `EG_CL_${Date.now().toString().slice(-6)}_${idx}`,
                    timeInForce: 'PostOnly' as const,
                    reduceOnly: true,
                    positionIdx: 0 as const,
                }));

                console_log(
                    `📦 [CLOSE_LIMIT] ${symbol} (попытка ${attempt}/${maxAttempts}): ставим ${orders.length} PostOnly ордеров от ${startPrice}`
                );

                await enqueueBybit(() => bybitRest.batchSubmitOrders('linear', orders));

                // 4. Ждём 4 секунды исполнения в стакане
                await sleep(4000);
            }

            // 5. Если за 5 попыток остался хвост — снимаем лимитки и добиваем по рынку
            await enqueueBybit(() => bybitRest.cancelAllOrders({ category: 'linear', symbol }));
            await sleep(300);
            await closeMarket.closeAllMarket(symbol);
        } finally {
            this.activeCloses.delete(symbol);
        }
    }

    private buildLadder(
        totalQty: number,
        startPrice: number,
        side: 'Buy' | 'Sell',
        spec: InstrumentSpec
    ): { qty: string; price: string }[] {
        const dir = side === 'Sell' ? 1 : -1;

        if (totalQty < spec.minOrderQty * 2) {
            return [
                {
                    qty: totalQty.toFixed(spec.qtyDecimals),
                    price: startPrice.toFixed(spec.priceDecimals),
                },
            ];
        }

        const parts = 3;
        const basePart = Math.floor(totalQty / parts / spec.qtyStep) * spec.qtyStep;
        let remaining = totalQty;
        const result: { qty: string; price: string }[] = [];

        for (let i = 0; i < parts; i++) {
            const q = i === parts - 1 ? remaining : basePart;
            if (q >= spec.minOrderQty) {
                const p = startPrice + dir * i * spec.tickSize;
                result.push({
                    qty: q.toFixed(spec.qtyDecimals),
                    price: p.toFixed(spec.priceDecimals),
                });
                remaining = Number((remaining - q).toFixed(spec.qtyDecimals));
            }
        }

        return result.length > 0
            ? result
            : [
                {
                    qty: totalQty.toFixed(spec.qtyDecimals),
                    price: startPrice.toFixed(spec.priceDecimals),
                },
            ];
    }
}

export const closeLimit = new CloseLimit();
