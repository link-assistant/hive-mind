import { access } from 'node:fs/promises';

// Box pins Chromium to its Playwright version. MCP can depend on a different
// revision, so selecting the chromium channel alone can miss the cached build.
export const IMAGE_CHROMIUM = '/home/box/.local/bin/hive-mind-chromium';

const hasImageChromium = await access(IMAGE_CHROMIUM).then(
  () => true,
  () => false
);

export const playwrightMcpOptions = (installed = hasImageChromium) => ['--isolated', '--headless', '--no-sandbox', '--timeout-action=600000', '--viewport-size', '1920x1080', ...(installed ? ['--executable-path', IMAGE_CHROMIUM] : [])];
