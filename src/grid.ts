import { bybitRest, enqueueBybit } from './bybit';
import { instruments } from './instruments';
import { SymbolGridState, TrancheState, WebhookPayload } from './types';
import { playSound } from './sound';
import { closeMarket } from './closeMarket';
import {console_log} from "./logger";
import { closeLimit } from './closeLimit';

const STEP_USDT = Number(process.env.GRID_STEP_USDT ?? 10);
const LEVERAGE = String(process.env.LEVERAGE ?? '1');

const ALLOWED_SYMBOLS = new Set(
    (process.env.ALLOWED_SYMBOLS ?? '')
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)
);

class GridEngine {
    private grids = new Map<string, SymbolGridState>();
    private configuredLeverage = new Set<string>();
    private busySymbols = new Set<string>();
    private normalizeSymbol(raw: string): string {
        return raw.trim().toUpperCase().replace(/\.P$/i, '');
    }
    // Множитель объёма в зависимости от глубины отката:
    // Ур. 2..5 -> 1.0x | Ур. 6..9 -> 1.5x | Ур. 10..13 -> 2.0x
    private getZoneMultiplier(level: number): number {
        if (level >= 10) return 2.0;
        if (level >= 6) return 1.5;
        return 1.0;
    }

    private isAllowed(symbol: string): boolean {
        return  true//ALLOWED_SYMBOLS.has(symbol); TODO
    }

    private hasOpenTranches(grid: SymbolGridState): boolean {
        for (const tr of grid.tranches.values()) {
            if (tr.isOpen) return true;
        }
        return false;
    }

    private getOrCreateGrid(symbol: string): SymbolGridState {
        let grid = this.grids.get(symbol);
        if (!grid) {
            const tranches = new Map<number, TrancheState>();
            for (let lvl = 2; lvl <= 13; lvl++) {
                tranches.set(lvl, { level: lvl, isOpen: false, entryPrice: 0, qty: '0', tpOrderLinkId: '' });
            }
            grid = {
                symbol,
                dir: 0,
                state: 0,
                canEnter: false,
                weight: 1,
                step: 0,
                lastPrice: 0,
                levels: [],
                tranches,
                activeEntry: null,
            };
            this.grids.set(symbol, grid);
        }
        return grid;
    }

    // Устанавливаем плечо 1x один раз при первом обращении к монете
    // private async ensureLeverage(symbol: string): Promise<void> {
    //     if (this.configuredLeverage.has(symbol)) return;
    //     await bybitRest.setLeverage({
    //         category: 'linear',
    //         symbol,
    //         buyLeverage: '1',
    //         sellLeverage: '1',
    //     });
    //     this.configuredLeverage.add(symbol);
    // }
    // Устанавливаем плечо из .env один раз при первом обращении к монете
    private async ensureLeverage(symbol: string): Promise<void> {
        if (this.configuredLeverage.has(symbol)) return;
        await enqueueBybit(() =>
            bybitRest.setLeverage({
                category: 'linear',
                symbol,
                buyLeverage: LEVERAGE,
                sellLeverage: LEVERAGE,
            })
        );
        this.configuredLeverage.add(symbol);
    }

    // Восстановление открытых ступеней и ждущих лимиток с биржи после перезапуска сервера
    public async restoreFromExchange(): Promise<void> {
        const time = new Date().toLocaleTimeString('ru-RU');
        try {
            const [posRes, ordRes] = await Promise.all([
                bybitRest.getPositionInfo({ category: 'linear', settleCoin: 'USDT', limit: 200 }),
                bybitRest.getActiveOrders({ category: 'linear', settleCoin: 'USDT', openOnly: 0, limit: 50 }),
            ]);

            if (posRes.retCode !== 0 || ordRes.retCode !== 0) {
                playSound('ERROR');
                console.error(`[${time}] ❌ Ошибка восстановления состояния: ${posRes.retMsg} | ${ordRes.retMsg}`);
                return;
            }

            // 1. Собираем открытые позиции по монетам (для определения направления и средней цены входа)
            const posMap = new Map<string, { dir: 1 | -1; avgPrice: number; size: number }>();
            for (const p of posRes.result?.list ?? []) {
                if (Number(p.size) > 0) {
                    const sym = this.normalizeSymbol(p.symbol);
                    posMap.set(sym, {
                        dir: p.side === 'Buy' ? 1 : -1,
                        avgPrice: Number(p.avgPrice),
                        size: Number(p.size),
                    });
                    this.configuredLeverage.add(sym);
                }
            }

            // 2. Разбираем все активные ордера с префиксом EG_
            let restoredTp = 0;
            let restoredEntry = 0;

            for (const ord of ordRes.result?.list ?? []) {
                const linkId: string = ord.orderLinkId ?? '';
                if (!linkId.startsWith('EG_')) continue;

                const sym = this.normalizeSymbol(ord.symbol);
                const parts = linkId.split('_'); // EG_L4_E_123456 или EG_L4_T_123456
                const level = Number(parts[1]?.replace('L', ''));
                const kind = parts[2];

                if (level < 2 || level > 13 || (kind !== 'E' && kind !== 'T')) continue;

                const grid = this.getOrCreateGrid(sym);
                this.configuredLeverage.add(sym);

                const posInfo = posMap.get(sym);
                if (posInfo) {
                    grid.dir = posInfo.dir;
                } else if (grid.dir === 0) {
                    // Если позиции ещё нет, определяем направление по стороне ордера
                    grid.dir = kind === 'E' ? (ord.side === 'Buy' ? 1 : -1) : (ord.side === 'Sell' ? 1 : -1);
                }

                if (kind === 'T') {
                    const tr = grid.tranches.get(level);
                    if (tr) {
                        tr.isOpen = true;
                        tr.entryPrice = posInfo?.avgPrice ?? Number(ord.price);
                        tr.qty = String(ord.qty);
                        tr.tpOrderLinkId = linkId;
                        restoredTp++;
                    }
                } else if (kind === 'E') {
                    if (grid.activeEntry) {
                        // Нашли дублирующий ордер на вход — сразу снимаем его на бирже
                        await bybitRest.cancelOrder({
                            category: 'linear',
                            symbol: ord.symbol,
                            orderLinkId: linkId,
                        });
                        console_log(`[${time}] 🧹 [${sym}] Снят дублирующий ордер на вход: ${linkId}`);
                    } else {
                        grid.activeEntry = {
                            level,
                            price: Number(ord.price),
                            qty: String(ord.qty),
                            orderLinkId: linkId,
                        };
                        restoredEntry++;
                    }
                }
            }

            (
                `[${time}] 🔄 Восстановление сетки завершено: активных тейков = ${restoredTp}, ждущих лимиток = ${restoredEntry}`
            );
            await this.healMissingTakeProfits(posMap);
        } catch (err) {
            playSound('ERROR');
            console.error(`[${time}] ❌ Сетевая ошибка при восстановлении сетки:`, err);
        }
    }
    // Проверка и довыставление тейка, если вход сработал во время рестарта или обрыва WS
    public async healMissingTakeProfits(
        posMap?: Map<string, { dir: 1 | -1; avgPrice: number; size: number }>
    ): Promise<void> {
        const time = new Date().toLocaleTimeString('ru-RU');

        // Если карту позиций не передали (вызов из WS reconnected) — запрашиваем через очередь
        let currentPos = posMap;
        if (!currentPos) {
            const posRes = await enqueueBybit(() =>
                bybitRest.getPositionInfo({ category: 'linear', settleCoin: 'USDT', limit: 200 })
            );
            if (posRes.retCode !== 0) return;

            currentPos = new Map();
            for (const p of posRes.result?.list ?? []) {
                if (Number(p.size) > 0) {
                    currentPos.set(this.normalizeSymbol(p.symbol), {
                        dir: p.side === 'Buy' ? 1 : -1,
                        avgPrice: Number(p.avgPrice),
                        size: Number(p.size),
                    });
                }
            }
        }

        for (const [symbol, pos] of currentPos.entries()) {
            const grid = this.getOrCreateGrid(symbol);
            const spec = await instruments.getSpec(symbol);

            // Считаем суммарный объём уже стоящих на бирже тейков по этой монете
            let coveredQty = 0;
            const openLevels: number[] = [];
            for (const tr of grid.tranches.values()) {
                if (tr.isOpen) {
                    coveredQty += Number(tr.qty);
                    openLevels.push(tr.level);
                }
            }

            const rawMissing = pos.size - coveredQty;
            const missingQty = Math.floor(rawMissing / spec.qtyStep) * spec.qtyStep;

            if (missingQty < spec.minOrderQty) continue;

            console_log(
                `[${time}] 🩹 [${symbol}] Обнаружен непокрытый объём: позиция=${pos.size}, в тейках=${coveredQty}, не хватает=${missingQty}`
            );

            // Ищем в истории сделок последнюю исполненную лимитку EG_L{N}_E_ через очередь
            const execRes = await enqueueBybit(() =>
                bybitRest.getExecutionList({
                    category: 'linear',
                    symbol,
                    limit: 20,
                })
            );

            const lastEntryExec = execRes.result?.list?.find(
                (e) => (e.orderLinkId ?? '').startsWith('EG_L') && (e.orderLinkId ?? '').includes('_E_')
            );

            let targetLevel = 2;
            let entryPrice = pos.avgPrice;

            if (lastEntryExec) {
                const parsedLvl = Number(lastEntryExec.orderLinkId.split('_')[1]?.replace('L', ''));
                if (parsedLvl >= 2 && parsedLvl <= 13 && !openLevels.includes(parsedLvl)) {
                    targetLevel = parsedLvl;
                } else {
                    const freeLvl = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].find((l) => !openLevels.includes(l));
                    if (freeLvl) targetLevel = freeLvl;
                }
                entryPrice = Number(lastEntryExec.execPrice) || pos.avgPrice;
            } else {
                const freeLvl = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].find((l) => !openLevels.includes(l));
                if (freeLvl) targetLevel = freeLvl;
            }

            // Определяем цену тейка: из актуальной сетки (Уровень N - 1) или безопасный отступ 1.5%
            let rawTp = grid.levels[targetLevel - 2];
            if (!rawTp || rawTp <= 0) {
                rawTp = pos.dir === 1 ? entryPrice * 1.015 : entryPrice * 0.985;
            }

            const tpPriceStr = await instruments.formatPrice(symbol, rawTp);
            const qtyStr = missingQty.toFixed(spec.qtyDecimals);
            const tpSide = pos.dir === 1 ? 'Sell' : 'Buy';
            const tpLinkId = `EG_L${targetLevel}_T_${Date.now().toString().slice(-6)}`;

            const submitRes = await enqueueBybit(() =>
                bybitRest.submitOrder({
                    category: 'linear',
                    symbol,
                    side: tpSide,
                    orderType: 'Limit',
                    qty: qtyStr,
                    price: tpPriceStr,
                    timeInForce: 'GTC',
                    reduceOnly: true,
                    positionIdx: 0,
                    orderLinkId: tpLinkId,
                })
            );

            if (submitRes.retCode === 0) {
                const tr = grid.tranches.get(targetLevel);
                if (tr) {
                    tr.isOpen = true;
                    tr.entryPrice = entryPrice;
                    tr.qty = qtyStr;
                    tr.tpOrderLinkId = tpLinkId;
                }
                console_log(
                    `[${time}] 🎯 [${symbol}] Восстановлен пропущенный тейк Ур.${targetLevel} (${qtyStr}) @ ${tpPriceStr}`
                );
            } else if (submitRes.retMsg?.includes('truncated to zero')) {
                // Весь объём позиции уже зарезервирован в закрывающих ордерах на бирже
                console_log(`[${time}] ℹ️ [${symbol}] Весь объём позиции уже покрыт ордерами на бирже`);
            } else {
                console.error(`[${time}] ❌ [${symbol}] Не удалось восстановить тейк: ${submitRes.retMsg}`);
            }
        }
    }
    // Снимок состояния всех сеток для эндпоинта GET /grids
    public getAllGrids() {
        return Array.from(this.grids.values()).map((g) => ({
            symbol: g.symbol,
            dir: g.dir === 1 ? 'LONG' : g.dir === -1 ? 'SHORT' : 'NONE',
            state: g.state,
            canEnter: g.canEnter,
            weight: g.weight,
            step: g.step,
            lastPrice: g.lastPrice,
            activeEntry: g.activeEntry,
            tranches: Array.from(g.tranches.values()),
            levels: g.levels,
        }));
    }
    // Приём вебхуков SYNC_GRID и RESET_ALL от TradingView
    public async handleWebhook(rawBody: unknown): Promise<void> {
        const data = (typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody) as WebhookPayload;
        if (!data?.event || !data?.symbol) return;

        const symbol = this.normalizeSymbol(data.symbol);
        if (!this.isAllowed(symbol)) {
            console_log(`⛔ Тикер ${symbol} не в белом списке, игнорируем`);
            return;
        }

        if (data.event === 'RESET_ALL') {
            await this.resetAll(symbol, data.reason);
            return;
        }

        if (data.event === 'SYNC_GRID') {
            const grid = this.getOrCreateGrid(symbol);

            // Если направление перевернулось или ушло в 0 — полный сброс
            if ((grid.dir !== 0 && data.dir !== 0 && grid.dir !== data.dir) || data.dir === 0) {
                await this.resetAll(symbol, 'TREND_FLIP_OR_ZERO');
            }

            grid.dir = data.dir;
            grid.state = data.state;
            grid.canEnter = data.can_enter;
            grid.step = data.step;
            grid.lastPrice = data.close;
            grid.levels = data.levels;
            const rawWeight = Number(data.weight);
            grid.weight = rawWeight === 2 || rawWeight === 3 ? rawWeight : 1;

            await this.reconcileEntryOrder(grid);
            if (this.hasOpenTranches(grid) && grid.dir !== 0 && grid.levels.length >= 15) {
                await closeMarket.setEmergencyStop(symbol, grid.dir, grid.levels[14], grid.step);
            }
        }
    }

    public async resetAll(symbol: string, reason: string): Promise<void> {
        playSound('ERROR');
        console_log(`🛑 [${symbol}] RESET_ALL (${reason})`);

        // Сбрасываем локальное состояние сетки в памяти сразу
        const grid = this.getOrCreateGrid(symbol);
        grid.activeEntry = null;
        for (const tr of grid.tranches.values()) {
            tr.isOpen = false;
            tr.entryPrice = 0;
            tr.tpOrderLinkId = '';
        }

        // Запускаем закрытие лесенкой PostOnly-лимиток (с отменой ордеров и добиванием по рынку в конце)
        // без await, чтобы сразу отдать HTTP 200 вебхуку TradingView
        closeLimit.closeAllLimit(symbol).catch((err) => {
            console.error(`❌ [${symbol}] Ошибка в цикле CloseLimit:`, err);
        });
    }


    // Реакция на события приватного WebSocket Bybit (исполнение входа или тейка)
    public async handleOrderUpdate(ord: any): Promise<void> {
        const symbol = this.normalizeSymbol(ord.symbol ?? '');
        const linkId: string = ord.orderLinkId ?? '';
        if (!this.isAllowed(symbol) || !linkId.startsWith('EG_')) return;

        const grid = this.getOrCreateGrid(symbol);
        const parts = linkId.split('_'); // Формат: EG_L4_E_123456 или EG_L4_T_123456
        const level = Number(parts[1]?.replace('L', ''));
        const kind = parts[2]; // 'E' (Entry) или 'T' (TakeProfit)

        if (ord.orderStatus === 'Filled') {
            const fillPrice = Number(ord.avgPrice || ord.price);
            const fillQty = String(ord.cumExecQty || ord.qty);

            if (kind === 'E') {
                playSound('ENTRY');
                console_log(`✅ [${symbol}] Вход Ур.${level} исполнен @ ${fillPrice} (qty=${fillQty})`);
                grid.activeEntry = null;
                grid.lastPrice = fillPrice;

                // 1. Мгновенно ставим жёсткий тейк-профит на Уровень (N - 1)
                const rawTp = grid.levels[level - 2]; // level - 1 в 1-индексации = index (level - 2)
                if (rawTp) {
                    const tpPriceStr = await instruments.formatPrice(symbol, rawTp);
                    const tpSide = grid.dir === 1 ? 'Sell' : 'Buy';
                    const tpLinkId = `EG_L${level}_T_${Date.now().toString().slice(-6)}`;

                    await bybitRest.submitOrder({
                        category: 'linear',
                        symbol,
                        side: tpSide,
                        orderType: 'Limit',
                        qty: fillQty,
                        price: tpPriceStr,
                        timeInForce: 'GTC',
                        reduceOnly: true,
                        positionIdx: 0,
                        orderLinkId: tpLinkId,
                    });

                    const tr = grid.tranches.get(level);
                    if (tr) {
                        tr.isOpen = true;
                        tr.entryPrice = fillPrice;
                        tr.qty = fillQty;
                        tr.tpOrderLinkId = tpLinkId;
                    }
                    console_log(`🎯 [${symbol}] Выставлен тейк Ур.${level}->${level - 1} @ ${tpPriceStr}`);
                    if (this.hasOpenTranches(grid) && grid.dir !== 0 && grid.levels.length >= 15) {
                        await closeMarket.setEmergencyStop(symbol, grid.dir, grid.levels[14], grid.step);
                    }
                }

                // 2. Сразу внутри свечи ставим следующую лимитку на вход глубже
                await this.reconcileEntryOrder(grid);
            } else if (kind === 'T') {
                playSound('TP');
                console_log(`💰 [${symbol}] Тейк Ур.${level} исполнен @ ${fillPrice}`);
                grid.lastPrice = fillPrice;
                const tr = grid.tranches.get(level);
                if (tr) {
                    tr.isOpen = false;
                    tr.entryPrice = 0;
                    tr.tpOrderLinkId = '';
                }

                // Сразу возвращаем лимитку на освободившийся уровень
                await this.reconcileEntryOrder(grid);
            }
        } else if (ord.orderStatus === 'Cancelled' || ord.orderStatus === 'Rejected') {
            if (grid.activeEntry?.orderLinkId === linkId) {
                grid.activeEntry = null;
            }
        }
    }

    // Управление единственной активной лимиткой на вход (ступени 3..8)
    private async reconcileEntryOrder(grid: SymbolGridState): Promise<void> {
        if (this.busySymbols.has(grid.symbol)) return;
        this.busySymbols.add(grid.symbol);
        try {
            if (!grid.canEnter || grid.dir === 0 || grid.levels.length < 15) {
                if (grid.activeEntry) {
                    await enqueueBybit(() =>
                    bybitRest.cancelOrder({
                        category: 'linear',
                        symbol: grid.symbol,
                        orderLinkId: grid.activeEntry.orderLinkId,
                    }))
                    grid.activeEntry = null;
                    //console_log(`❌ [${grid.symbol}] Активная лимитка снята (режим Сушка/Стоп)`);
                }
                return;
            }

            // Ищем крайний (лучший) открытый вход для защиты шага
            let extremeEntry: number | null = null;
            for (const tr of grid.tranches.values()) {
                if (tr.isOpen) {
                    extremeEntry =
                        extremeEntry === null
                            ? tr.entryPrice
                            : grid.dir === 1
                                ? Math.min(extremeEntry, tr.entryPrice)
                                : Math.max(extremeEntry, tr.entryPrice);
                }
            }

            // Ищем лучший свободный уровень 3..8 со стороны отката
            let targetLevel: number | null = null;
            let targetPrice = 0;
            for (let lvl = 2; lvl <= 13; lvl++) {
                const tr = grid.tranches.get(lvl)!;
                if (tr.isOpen) continue;

                const candPx = grid.levels[lvl - 1];
                const isPullbackSide = grid.dir === 1 ? candPx < grid.lastPrice : candPx > grid.lastPrice;
                const stepRespected =
                    extremeEntry === null
                        ? true
                        : grid.dir === 1
                            ? candPx <= extremeEntry - grid.step * 0.8
                            : candPx >= extremeEntry + grid.step * 0.8;

                if (isPullbackSide && stepRespected) {
                    targetLevel = lvl;
                    targetPrice = candPx;
                    break;
                }
            }

            // Если активная лимитка уже стоит — проверяем, не устарела ли она
            if (grid.activeEntry) {
                const sameLevel = grid.activeEntry.level === targetLevel;
                const smallShift = Math.abs(grid.activeEntry.price - targetPrice) <= grid.step * 0.2;
                if (sameLevel && smallShift) return; // Ничего не дёргаем

                await bybitRest.cancelOrder({
                    category: 'linear',
                    symbol: grid.symbol,
                    orderLinkId: grid.activeEntry.orderLinkId,
                });
                grid.activeEntry = null;
            }

            if (targetLevel === null) return;

            await this.ensureLeverage(grid.symbol);

            const zoneMult = this.getZoneMultiplier(targetLevel);
            const stepBudgetUsdt = STEP_USDT * grid.weight * zoneMult;
            const priceStr = await instruments.formatPrice(grid.symbol, targetPrice);
            const qtyStr = await instruments.calcQty(grid.symbol, stepBudgetUsdt, Number(priceStr));


            // const priceStr = await instruments.formatPrice(grid.symbol, targetPrice);
            // const qtyStr = await instruments.calcQty(grid.symbol, STEP_USDT, Number(priceStr));

            const entrySide = grid.dir === 1 ? 'Buy' : 'Sell';
            const linkId = `EG_L${targetLevel}_E_${Date.now().toString().slice(-6)}`;

            const res = await enqueueBybit(() =>
                bybitRest.submitOrder({
                    category: 'linear',
                    symbol: grid.symbol,
                    side: entrySide,
                    orderType: 'Limit',
                    qty: qtyStr,
                    price: priceStr,
                    timeInForce: 'GTC',
                    positionIdx: 0,
                    orderLinkId: linkId,
                })
            );

            if (res.retCode === 0) {
                grid.activeEntry = { level: targetLevel, price: Number(priceStr), qty: qtyStr, orderLinkId: linkId };
                console_log(`⏳ [${grid.symbol}] Лимитка [${grid.weight}💰 | ${zoneMult}x] Ур.${targetLevel} (${entrySide}) @ ${priceStr} (qty=${qtyStr})`);
            } else {
                console.error(`❌ [${grid.symbol}] Ошибка выставления лимитки: ${res.retMsg}`);
            }
        } finally {
            this.busySymbols.delete(grid.symbol);
        }

    }
}

export const gridEngine = new GridEngine();
