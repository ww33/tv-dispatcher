import { bybitRest } from './bybit';

export interface InstrumentSpec {
    symbol: string;
    tickSize: number;
    priceDecimals: number;
    qtyStep: number;
    qtyDecimals: number;
    minOrderQty: number;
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

        const spec: InstrumentSpec = {
            symbol: cleanSymbol,
            tickSize: Number(tickStr),
            priceDecimals: this.countDecimals(tickStr),
            qtyStep: Number(stepStr),
            qtyDecimals: this.countDecimals(stepStr),
            minOrderQty: Number(info.lotSizeFilter.minOrderQty),
        };

        this.cache.set(cleanSymbol, spec);
        console.log(
            `📏 Спецификация ${cleanSymbol}: tickSize=${tickStr}, qtyStep=${stepStr}, minQty=${spec.minOrderQty}`
        );
        return spec;
    }

    // Округление цены под правила монеты -> строка для Bybit API
    public async formatPrice(symbol: string, rawPrice: number): Promise<string> {
        const spec = await this.getSpec(symbol);
        const rounded = Math.round(rawPrice / spec.tickSize) * spec.tickSize;
        return rounded.toFixed(spec.priceDecimals);
    }

    // Расчёт объёма в контрактах из фиксированной суммы в USDT
    public async calcQty(symbol: string, usdtAmount: number, price: number): Promise<string> {
        const spec = await this.getSpec(symbol);
        const rawQty = usdtAmount / price;
        // Округляем вниз до кратного qtyStep, чтобы не превысить заданный бюджет
        let stepped = Math.floor(rawQty / spec.qtyStep) * spec.qtyStep;
        if (stepped < spec.minOrderQty) {
            stepped = spec.minOrderQty;
        }
        return stepped.toFixed(spec.qtyDecimals);
    }
}

export const instruments = new InstrumentCache();
