import { existsSync } from 'node:fs';

// Box pins Chromium to its Playwright version. MCP can depend on a different
// revision, so selecting the chromium channel alone can miss the cached build.
export const IMAGE_CHROMIUM = '/home/box/.local/bin/hive-mind-chromium';

// hive-sync-ok: one local file check at module initialization, before preparing any task.
const hasImageChromium = existsSync(IMAGE_CHROMIUM);

export const playwrightMcpOptions = (installed = hasImageChromium) => ['--isolated', '--headless', '--no-sandbox', '--timeout-action=600000', '--viewport-size', '1920x1080', ...(installed ? ['--executable-path', IMAGE_CHROMIUM] : [])];
