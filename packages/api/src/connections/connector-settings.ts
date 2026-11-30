// [[CHN747]] red stub: importable, behaviour missing.
export const GMAIL_DEFINITION = { connector: 'gmail', settings: [] as never[] }
export async function sealSetting(
  _key: Uint8Array,
  _keyVersion: number,
  _plaintext: string,
  _iv: Uint8Array,
): Promise<{ value: string; secret: true; keyVersion: number }> {
  return { value: 'stub', secret: true, keyVersion: 0 }
}
export async function openSecret(
  _key: Uint8Array | null,
  _keyVersion: number | null,
  _row: { name: string; value: string; keyVersion: number | null },
): Promise<{ value: string } | { problem: string }> {
  return { value: 'stub' }
}
