const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i;
// Names that describe how a secret is handled, not the secret itself (GIT_CREDENTIAL_HELPER, X_CREDENTIAL_MODE).
const DESCRIPTIVE_NAME = /(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)S?_(?:\w+_)?(?:MODE|HELPER|TYPE|KIND|PROVIDER|BACKEND|FORMAT|ALGORITHM)$/i;
const QUANTITY_NAME = /(?:^|_)MAX_(?:\w+_)?TOKENS$|(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)S?_(?:\w+_)?(?:LIMIT|COUNT|SIZE|LENGTH|TTL|TIMEOUT|SECONDS|MS)$/i;

/**
 * Decide whether an environment value is masked. Exemptions need both a descriptive name and a value that
 * cannot be a real key: one short lowercase word, or a small number. Everything else that matched before
 * still matches, including weak passwords in variables such as DB_PASSWORD or API_KEY_PROD.
 */
export function isSecretVariable(name: string, value: string): boolean {
  if (!SECRET_NAME.test(name) || value.length < 4) return false;
  if (/^(?:true|false|null|none)$/i.test(value)) return false;
  if (DESCRIPTIVE_NAME.test(name) && /^[a-z]{4,16}(?:-[a-z]{1,16})?$/.test(value)) return false;
  if (QUANTITY_NAME.test(name) && /^\d{4,9}$/.test(value)) return false;
  return true;
}
const secrets = [...new Set(Object.entries(process.env).filter(([k,v]) => v && isSecretVariable(k, v)).map(([,v]) => v!))].sort((a,b)=> b.length-a.length);
// A shorter value can occur inside a generated ID or hash by chance. A real key of this length cannot.
const longSecrets = secrets.filter(v => v.length >= 16);

function mask(value: string, values: string[]): string {
  let s = value;
  for (const secret of values) s = s.split(secret).join('[REDACTED]');
  return s.replace(/\b(?:sk-(?:or-|ant-)?[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,})\b/g, '[REDACTED]').replace(/(Bearer\s+)[^\s"']+/gi, '$1[REDACTED]');
}
// Whole-string machine values: UUID, SHA-256 and the canonical ISO timestamp.
const MACHINE_VALUE = /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{64}|\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)$/i;
export function safeText(value: string): string {
  return mask(value, MACHINE_VALUE.test(value) ? longSecrets : secrets);
}

/** Closed protocol vocabulary. These exact values are public, and masking one makes a saved record invalid. */
export const PROTOCOL_VALUES: Record<string, readonly string[]> = {
  provider: ['openrouter', 'claude'], backend: ['api', 'sdk', 'cli'], credentialMode: ['api-key', 'subscription'],
  resultFormat: ['text', 'json'], networkPolicy: ['provider-only'],
  allowedOperations: ['read_file', 'write_file', 'list_files'],
  state: ['QUEUED', 'RUNNING', 'AWAITING_REVIEW', 'DISCARDED', 'COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED', 'BLOCKED'],
};
/** A variable such as SSH_KEY_DIR can name a parent of the project. That is a location, not a secret in the path. */
function safeRoot(value: string): string {
  const inside = (v: string) => v.startsWith('/') && (value === v || value.startsWith(v.replace(/\/+$/, '') + '/'));
  return mask(value, secrets.filter(v => !inside(v)));
}
function redactField(key: string, value: unknown): unknown {
  if (/^(authorization|api.?key|token|secret|password)$/i.test(key)) return '[REDACTED]';
  const allowed = Object.hasOwn(PROTOCOL_VALUES, key) ? PROTOCOL_VALUES[key]! : undefined;
  const keep = (v: unknown) => typeof v === 'string' && !!allowed?.includes(v);
  if (keep(value)) return value;
  if (allowed && Array.isArray(value)) return value.map(v => keep(v) ? v : redact(v));
  if (key === 'workspaceRoot' && typeof value === 'string') return safeRoot(value);
  return redact(value);
}
export function redact(value: unknown): unknown {
  if (typeof value === 'string') return safeText(value);
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,redactField(k,v)]));
  return value;
}
