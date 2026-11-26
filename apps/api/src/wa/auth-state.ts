import { BufferJSON, initAuthCreds, proto, type AuthenticationCreds, type AuthenticationState, type SignalDataTypeMap } from '@whiskeysockets/baileys';
import { systemPool } from '../db/pool.js';
import { decryptSecret, encryptSecret } from '../lib/crypto.js';

/**
 * Sessão do Baileys guardada no PostgreSQL, cifrada (AES-256-GCM), uma linha
 * por chave. Mesmo formato do useMultiFileAuthState da biblioteca (creds +
 * "<tipo>-<id>"), só que no banco: sobrevive a troca de servidor, não fica em
 * arquivo solto e a cifragem é presa à conexão (AAD), então copiar a linha de
 * uma conexão para outra não funciona.
 */
export async function useDbAuthState(connectionId: string, tenantId: string): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }> {
  const aad = (key: string) => `wa:${connectionId}:${key}`;

  async function read(key: string): Promise<unknown> {
    const r = await systemPool.query('SELECT value_enc FROM wa_auth WHERE connection_id = $1 AND key = $2', [connectionId, key]);
    if (!r.rowCount) return null;
    try {
      return JSON.parse(decryptSecret(r.rows[0].value_enc, aad(key)), BufferJSON.reviver);
    } catch {
      return null;   // chave corrompida: o Baileys refaz a negociação dessa chave
    }
  }

  async function writeMany(entries: [string, unknown][]): Promise<void> {
    if (!entries.length) return;
    const keys: string[] = [];
    const values: string[] = [];
    for (const [key, value] of entries) {
      keys.push(key);
      values.push(encryptSecret(JSON.stringify(value, BufferJSON.replacer), aad(key)));
    }
    await systemPool.query(
      `INSERT INTO wa_auth (connection_id, tenant_id, key, value_enc)
       SELECT $1, $2, k, v FROM unnest($3::text[], $4::text[]) AS t(k, v)
       ON CONFLICT (connection_id, key) DO UPDATE SET value_enc = EXCLUDED.value_enc, updated_at = now()`,
      [connectionId, tenantId, keys, values],
    );
  }

  async function removeMany(keys: string[]): Promise<void> {
    if (!keys.length) return;
    await systemPool.query('DELETE FROM wa_auth WHERE connection_id = $1 AND key = ANY($2)', [connectionId, keys]);
  }

  const creds = ((await read('creds')) as AuthenticationCreds | null) ?? initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
          const data: { [id: string]: SignalDataTypeMap[T] } = {};
          if (!ids.length) return data;
          const keys = ids.map(id => `${type}-${id}`);
          const r = await systemPool.query('SELECT key, value_enc FROM wa_auth WHERE connection_id = $1 AND key = ANY($2)', [connectionId, keys]);
          const found = new Map<string, string>(r.rows.map(row => [row.key, row.value_enc]));
          for (const id of ids) {
            const enc = found.get(`${type}-${id}`);
            if (!enc) continue;
            try {
              let value = JSON.parse(decryptSecret(enc, aad(`${type}-${id}`)), BufferJSON.reviver);
              if (type === 'app-state-sync-key' && value) value = proto.Message.AppStateSyncKeyData.fromObject(value);
              data[id] = value;
            } catch { /* ignora chave ilegível */ }
          }
          return data;
        },
        set: async data => {
          const toWrite: [string, unknown][] = [];
          const toRemove: string[] = [];
          for (const category in data) {
            const items = data[category as keyof typeof data] as Record<string, unknown> | undefined;
            for (const id in items) {
              const value = items[id];
              if (value) toWrite.push([`${category}-${id}`, value]);
              else toRemove.push(`${category}-${id}`);
            }
          }
          await writeMany(toWrite);
          await removeMany(toRemove);
        },
      },
    },
    saveCreds: () => writeMany([['creds', creds]]),
  };
}

export async function clearDbAuthState(connectionId: string): Promise<void> {
  await systemPool.query('DELETE FROM wa_auth WHERE connection_id = $1', [connectionId]);
}
