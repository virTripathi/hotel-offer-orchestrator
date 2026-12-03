const SENSITIVE_KEYS = new Set([
  'password',
  'passwd',
  'secret',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'apikey',
  'authorization',
  'auth',
  'cookie',
  'setcookie',
  'session',
  'sessionid',
  'jwt',
  'privatekey',
  'clientsecret',
  'credential',
  'credentials',
  'redisurl',
  'suppliercontroltoken',
  'email',
  'emailaddress',
  'phone',
  'phonenumber',
  'mobile',
  'ssn',
  'passport',
  'passportnumber',
  'nationalid',
  'taxid',
  'dob',
  'dateofbirth',
  'birthdate',
  'address',
  'street',
  'postalcode',
  'zipcode',
  'firstname',
  'lastname',
  'fullname',
  'guestname',
  'customername',
  'username',
  'ip',
  'ipaddress',
  'clientip',
  'remoteaddress',
  'xforwardedfor',
  'forwarded',
  'useragent',
  'creditcard',
  'cardnumber',
  'cvv',
  'iban',
  'bankaccount',
]);

const URL_CREDENTIALS_RE = /((?:rediss?|https?|amqp|postgres(?:ql)?|mysql):\/\/)([^:\s/@]*):([^@\s/]+)@/gi;
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const KNOWN_KEY_PREFIX_RE = /\b(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]+)\b/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|1?\d\d?)\b/g;
const SSN_RE = /(?<![A-Za-z0-9-])\d{3}-\d{2}-\d{4}(?![A-Za-z0-9-])/g;
const CARD_RE =
  /(?<![A-Za-z0-9-])(?:(?:4\d{3}|5[1-5]\d{2}|6(?:011|5\d{2}))(?:[ -]?\d{4}){3}|4\d{12}|3[47]\d{2}[ -]?\d{6}[ -]?\d{5}|3[47]\d{13})(?![A-Za-z0-9-])/g;
const PHONE_RE =
  /(?<![A-Za-z0-9.-])(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}(?![A-Za-z0-9-])/g;

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function isSensitiveKey(key: string): boolean {
  const norm = normalizeKey(key);
  if (SENSITIVE_KEYS.has(norm)) {
    return true;
  }
  return (
    norm.endsWith('password') ||
    norm.endsWith('secret') ||
    norm.endsWith('token') ||
    norm.endsWith('apikey') ||
    norm.endsWith('credential') ||
    norm.endsWith('credentials')
  );
}

export function redactString(input: string): string {
  return input
    .replace(URL_CREDENTIALS_RE, '$1[REDACTED]:[REDACTED]@')
    .replace(BEARER_RE, '$1 [REDACTED]')
    .replace(JWT_RE, '[REDACTED_JWT]')
    .replace(KNOWN_KEY_PREFIX_RE, '[REDACTED_SECRET]')
    .replace(EMAIL_RE, '[REDACTED_EMAIL]')
    .replace(SSN_RE, '[REDACTED_SSN]')
    .replace(CARD_RE, '[REDACTED_CARD]')
    .replace(PHONE_RE, '[REDACTED_PHONE]')
    .replace(IPV4_RE, '[REDACTED_IP]');
}

export function sanitizeUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return redactString(rawUrl.split('?')[0] ?? rawUrl);
  }
}

export function redactLogData(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return redactString(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value instanceof Error) {
    // GDPR/Security: omit raw stack traces from logs and redact message text.
    return {
      errorName: value.name,
      message: redactString(value.message),
    };
  }
  if (depth >= 6) {
    return '[TRUNCATED]';
  }
  if (typeof value !== 'object') {
    return '[UNSERIALIZABLE]';
  }
  if (seen.has(value)) {
    return '[CIRCULAR]';
  }
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactLogData(item, depth + 1, seen));
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (isSensitiveKey(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactLogData(v, depth + 1, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}
