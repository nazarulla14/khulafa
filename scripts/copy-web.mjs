import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const webDirectory = resolve(projectRoot, 'www');

await mkdir(webDirectory, { recursive: true });
await copyFile(
  resolve(projectRoot, 'index.html'),
  resolve(webDirectory, 'index.html'),
);
