// Подгрузка локальных изображений в base64 во входящем session/prompt.

export const PROMPT_IMAGES_MJS = `// Подгрузка локальных изображений в base64 во входящем session/prompt.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

function findAttachmentInThreadStorage(name) {
  if (!name || name.includes('/') || name.includes('..')) return null;
  const root = join(homedir(), '.bb', 'thread-storage');
  if (!existsSync(root)) return null;
  try {
    for (const entry of readdirSync(root)) {
      if (!entry.startsWith('thr_')) continue;
      const cand = join(root, entry, 'Attachments', name);
      if (existsSync(cand)) return cand;
    }
  } catch {}
  return null;
}

function resolveImageFile(item, cwd) {
  const candidates = [];
  if (typeof item.uri === 'string' && item.uri.startsWith('file://')) {
    try {
      candidates.push(fileURLToPath(item.uri));
    } catch {}
  }
  if (typeof item.path === 'string' && item.path) {
    if (isAbsolute(item.path)) candidates.push(item.path);
    else {
      if (cwd) candidates.push(join(cwd, item.path));
      if (process.env.BB_THREAD_STORAGE) {
        candidates.push(join(process.env.BB_THREAD_STORAGE, 'Attachments', basename(item.path)));
      }
      const found = findAttachmentInThreadStorage(basename(item.path));
      if (found) candidates.push(found);
    }
  }
  return candidates.find((p) => p && existsSync(p)) ?? null;
}

export function normalizePrompt(prompt, cwd, log) {
  if (!Array.isArray(prompt)) return prompt;
  return prompt.map((item) => {
    if (!item || (item.type !== 'image' && item.type !== 'localImage')) return item;
    if (item.type === 'image' && typeof item.data === 'string' && item.data.length > 0) return item;
    const file = resolveImageFile(item, cwd);
    if (file) {
      try {
        const buf = readFileSync(file);
        if (buf.length > 0) {
          const mimeType = item.mimeType || MIME_BY_EXT[extname(file).toLowerCase()] || 'image/png';
          return { type: 'image', mimeType, data: buf.toString('base64') };
        }
      } catch (e) {
        log?.(\`ошибка чтения изображения \${file}: \${e.message}\`);
      }
    }
    const label = item.uri || item.path || 'без данных';
    log?.(\`изображение без base64 заменено ссылкой: \${label}\`);
    return { type: 'text', text: \`[Вложенное изображение: \${label}]\` };
  });
}
`;
