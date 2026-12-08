export function console_log(...args: unknown[]): void {
    const time = new Date().toLocaleTimeString('ru-RU', {
        timeZone: 'Europe/Moscow',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
    });
    console.log(`[${time}]`, ...args);
}