import { bybitRest } from './bybit';
import {console_log} from "./logger";

export interface InstrumentSpec {
    symbol: string;
    tickSize: number;
    priceDecimals: number;
    qtyStep: number;
    qtyDecimals: number;
    minOrderQty: number;
    minNotionalValue: number;
}

class InstrumentCache {
    private cache = new Map<string, InstrumentSpec>();

    // Считаем количество знаков после запятой из строки вида "0.001" -> 3
    private countDecimals(stepStr: string): number {
        if (!stepStr.includes('.')) return 0;
        return stepStr.replace(/0+$/, '').split('.')[1]?.length ?? 0;
    }

    // Получаем и кэшируем параметры монеты с Bybit
    public async getSpec(symbol: string): Promise<InstrumentSpec> {
        const cleanSymbol = symbol.trim().toUpperCase();
        const cached = this.cache.get(cleanSymbol);
        if (cached) return cached;

        const res = await bybitRest.getInstrumentsInfo({
            category: 'linear',
            symbol: cleanSymbol,
        });

        const info = res.result?.list?.[0];
        if (res.retCode !== 0 || !info) {
            throw new Error(`Не удалось получить спецификацию ${cleanSymbol}: ${res.retMsg}`);
        }

        const tickStr = info.priceFilter.tickSize;
        const stepStr = info.lotSizeFilter.qtyStep;
        const minNotional = Number(info.lotSizeFilter.minNotionalValue || 5);

        const spec: InstrumentSpec = {
            symbol: cleanSymbol,
            tickSize: Number(tickStr),
            priceDecimals: this.countDecimals(tickStr),
            qtyStep: Number(stepStr),
            qtyDecimals: this.countDecimals(stepStr),
            minOrderQty: Number(info.lotSizeFilter.minOrderQty),
            minNotionalValue: minNotional > 0 ? minNotional : 5,
        };

        this.cache.set(cleanSymbol, spec);
        console_log(
            `📏 Спецификация ${cleanSymbol}: tickSize=${tickStr}, qtyStep=${stepStr}, minQty=${spec.minOrderQty}, minNotional=${spec.minNotionalValue}$`
        );
        return spec;
    }

    // Округление цены под правила монеты -> строка для Bybit API
    public async formatPrice(symbol: string, rawPrice: number): Promise<string> {
        const spec = await this.getSpec(symbol);
        const rounded = Math.round(rawPrice / spec.tickSize) * spec.tickSize;
        return rounded.toFixed(spec.priceDecimals);
    }

    // Расчёт объёма в контрактах из фиксированной суммы в USDT с учётом minNotionalValue
    public async calcQty(symbol: string, usdtAmount: number, price: number): Promise<string> {
        const spec = await this.getSpec(symbol);
        const rawQty = usdtAmount / price;

        // 1. Округляем вниз до кратного qtyStep
        let stepped = Math.floor(rawQty / spec.qtyStep) * spec.qtyStep;
        if (stepped < spec.minOrderQty) {
            stepped = spec.minOrderQty;
        }

        // 2. Если итоговый номинал меньше минимально разрешённого биржей — поднимаем на шаг вверх
        while (stepped * price < spec.minNotionalValue) {
            stepped += spec.qtyStep;
        }

        return stepped.toFixed(spec.qtyDecimals);
    }
}

export const instruments = new InstrumentCache();