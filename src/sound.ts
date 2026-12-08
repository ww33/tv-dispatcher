import { exec } from 'child_process';

export type SoundType = 'ENTRY' | 'TP' | 'ERROR';

const SOUND_FILES: Record<SoundType, string> = {
    ENTRY: 'C:\\Windows\\Media\\Windows Notify System Generic.wav',
    TP: 'C:\\Windows\\Media\\tada.wav',
    ERROR: 'C:\\Windows\\Media\\Windows Critical Stop.wav',
};

const ENABLED_SOUNDS = new Set(
    (process.env.ENABLED_SOUNDS ?? 'ENTRY,TP,ERROR')
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)
);

export function playSound(type: SoundType): void {
    if (process.platform !== 'win32') return;
    if (!ENABLED_SOUNDS.has(type)) return;

    const filePath = SOUND_FILES[type];
    const cmd = `powershell -NoProfile -NonInteractive -Command "(New-Object Media.SoundPlayer '${filePath}').PlaySync()"`;

    exec(cmd, (err) => {
        if (err) {
            process.stdout.write('\x07');
        }
    });
}