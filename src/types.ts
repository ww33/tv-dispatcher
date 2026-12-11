export interface SyncGridPayload {
    event: 'SYNC_GRID';
    symbol: string;
    dir: 1 | -1 | 0;
    state: number;
    can_enter: boolean;
    step: number;
    close: number;
    levels: number[]; // Индекс 0 = Уровень 1 ... Индекс 9 = Уровень 10
    weight?: number;
}

export interface ResetAllPayload {
    event: 'RESET_ALL';
    symbol: string;
    reason: string;
    price?: number;
}

export type WebhookPayload = SyncGridPayload | ResetAllPayload;

export interface TrancheState {
    level: number;       // Номер уровня 3..8
    isOpen: boolean;
    entryPrice: number;
    qty: string;
    tpOrderLinkId: string;
}

export interface ActiveEntryOrder {
    level: number;
    price: number;
    qty: string;
    orderLinkId: string;
}

export interface SymbolGridState {
    symbol: string;
    dir: 1 | -1 | 0;
    state: number;
    canEnter: boolean;
    step: number;
    lastPrice: number;
    levels: number[];
    tranches: Map<number, TrancheState>;
    activeEntry: ActiveEntryOrder | null;
    weight: number;
}