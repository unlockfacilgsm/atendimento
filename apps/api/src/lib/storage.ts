import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';

// Armazenamento de arquivos com prefixo obrigatório por empresa:
//   <STORAGE_DIR>/tenants/<tenantId>/<chave>
// Driver de disco hoje; a mesma interface aceita um driver S3 depois.
const root = () => path.resolve(config.storageDir);
const SAFE_KEY = /^[a-z0-9][a-z0-9/_.-]{0,200}$/;

function resolveKey(tenantId: string, key: string): string {
  if (!/^[0-9a-f-]{36}$/.test(tenantId) || !SAFE_KEY.test(key) || key.includes('..')) throw new Error('Chave de arquivo inválida');
  const base = path.join(root(), 'tenants', tenantId);
  const abs = path.resolve(base, key);
  if (!abs.startsWith(base + path.sep)) throw new Error('Chave de arquivo inválida');
  return abs;
}

export const storage = {
  async put(tenantId: string, key: string, data: Buffer): Promise<string> {
    const abs = resolveKey(tenantId, key);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, data);
    return key;
  },
  async get(tenantId: string, key: string): Promise<Buffer | null> {
    try { return await readFile(resolveKey(tenantId, key)); } catch { return null; }
  },
  async remove(tenantId: string, key: string): Promise<void> {
    await rm(resolveKey(tenantId, key), { force: true });
  },
  /** Exclusão definitiva da empresa: apaga a pasta inteira dela. */
  async removeTenant(tenantId: string): Promise<void> {
    if (!/^[0-9a-f-]{36}$/.test(tenantId)) throw new Error('Empresa inválida');
    await rm(path.join(root(), 'tenants', tenantId), { recursive: true, force: true });
  },
};
