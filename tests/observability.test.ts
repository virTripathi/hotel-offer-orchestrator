import { describe, expect, it, vi } from 'vitest';
import { logger } from '../src/observability/logger.js';
import { createTemporalWorkerLogger } from '../src/temporal/workerLogger.js';
import { redactLogData, redactString, sanitizeUrl } from '../src/observability/redaction.js';
import {
  generateTraceId,
  getTraceId,
  isValidUuidV4,
  runWithTraceContext,
} from '../src/observability/traceContext.js';

describe('Trace context', () => {
  it('generates valid UUID v4 trace IDs and scopes AsyncLocalStorage context', () => {
    const id = generateTraceId();
    expect(isValidUuidV4(id)).toBe(true);
    expect(isValidUuidV4('not-a-uuid')).toBe(false);
    expect(getTraceId()).toBeUndefined();

    const inside = runWithTraceContext(id, () => getTraceId());
    expect(inside).toBe(id);
    expect(getTraceId()).toBeUndefined();
  });
});

describe('GDPR & Secret Redaction', () => {
  it('redacts credentials, tokens, JWTs, emails, IPs, SSNs, cards, and phone numbers in strings', () => {
    expect(redactString('redis://user:supersecret@redis.internal:6379')).toBe(
      'redis://[REDACTED]:[REDACTED]@redis.internal:6379',
    );
    expect(redactString('rediss://:passwordonly@redis.internal:6380')).toBe(
      'rediss://[REDACTED]:[REDACTED]@redis.internal:6380',
    );
    expect(redactString('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456.sig_987654')).toBe(
      'Authorization: Bearer [REDACTED]',
    );
    expect(redactString('jwt eyJhbGciOiJIUzI1NiJ9.abcdef123456.sig_987654 leaked')).toBe(
      'jwt [REDACTED_JWT] leaked',
    );
    expect(redactString('keys sk-1234567890abcdef1234 AKIAIOSFODNN7EXAMPLE')).toBe(
      'keys [REDACTED_SECRET] [REDACTED_SECRET]',
    );
    expect(redactString('contact john.doe@example.com from 192.168.1.42')).toBe(
      'contact [REDACTED_EMAIL] from [REDACTED_IP]',
    );
    expect(redactString('ssn 123-45-6789 phone +1-415-555-0199 card 4111-1111-1111-1111')).toBe(
      'ssn [REDACTED_SSN] phone [REDACTED_PHONE] card [REDACTED_CARD]',
    );
    expect(redactString('trace 11111111-1111-4111-8111-111111111111 and 41111111-1111-4111-8111-111111111111')).toBe(
      'trace 11111111-1111-4111-8111-111111111111 and 41111111-1111-4111-8111-111111111111',
    );
  });

  it('sanitizes URLs by stripping query parameters and credentials', () => {
    expect(sanitizeUrl('https://user:pass@supplier.local/hotels?city=delhi&apiKey=secret')).toBe(
      'https://supplier.local/hotels',
    );
    expect(sanitizeUrl('not-a-url?token=abc')).toBe('not-a-url');
  });

  it('recursively redacts PII/secret keys, handles cycles and Errors without stack leaks, and preserves hotel domain fields', () => {
    const shared = { tag: 'shared' };
    const cyclic: Record<string, unknown> = {
      name: 'Holtin',
      price: 5340,
      city: 'delhi',
      firstRef: shared,
      secondRef: shared,
      email: 'guest@example.com',
      firstName: 'Alice',
      clientIp: '10.0.0.5',
      authorization: 'Bearer abcdef',
      nested: {
        redisUrl: 'redis://:secret@redis:6379',
        customSecret: 'xyz',
      },
      err: new Error('Failed connecting to redis://user:pw@10.1.2.3:6379 for jane@doe.com'),
    };
    cyclic['self'] = cyclic;

    const redacted = redactLogData(cyclic) as Record<string, unknown>;
    expect(redacted['name']).toBe('Holtin');
    expect(redacted['price']).toBe(5340);
    expect(redacted['city']).toBe('delhi');
    expect(redacted['firstRef']).toEqual({ tag: 'shared' });
    expect(redacted['secondRef']).toEqual({ tag: 'shared' });
    expect(redacted['email']).toBe('[REDACTED]');
    expect(redacted['firstName']).toBe('[REDACTED]');
    expect(redacted['clientIp']).toBe('[REDACTED]');
    expect(redacted['authorization']).toBe('[REDACTED]');
    expect(redacted['nested']).toEqual({
      redisUrl: '[REDACTED]',
      customSecret: '[REDACTED]',
    });
    expect(redacted['err']).toEqual({
      errorName: 'Error',
      message: 'Failed connecting to redis://[REDACTED]:[REDACTED]@[REDACTED_IP]:6379 for [REDACTED_EMAIL]',
    });
    expect(redacted['self']).toBe('[CIRCULAR]');
  });
});

describe('Centralized Logger & Temporal Logger Adapter', () => {
  it('emits structured JSON with traceId from AsyncLocalStorage and redacted payloads', () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    logger.configure({ level: 'info', service: 'api-test' });
    const traceId = generateTraceId();

    runWithTraceContext(traceId, () => {
      logger.debug('suppressed debug log');
      logger.info('processing city', {
        city: 'delhi',
        token: 'secret-value',
        level: 'error',
        service: 'spoofed',
      });
      logger.warn('upstream warning for user@example.com');
    });

    expect(infoSpy).toHaveBeenCalledTimes(1);
    const infoLine = JSON.parse(infoSpy.mock.calls[0]![0] as string) as Record<string, unknown>;
    expect(infoLine['level']).toBe('info');
    expect(infoLine['service']).toBe('api-test');
    expect(infoLine['traceId']).toBe(traceId);
    expect(infoLine['city']).toBe('delhi');
    expect(infoLine['token']).toBe('[REDACTED]');

    expect(errSpy).toHaveBeenCalledTimes(1);
    const warnLine = JSON.parse(errSpy.mock.calls[0]![0] as string) as Record<string, unknown>;
    expect(warnLine['level']).toBe('warn');
    expect(warnLine['traceId']).toBe(traceId);
    expect(warnLine['message']).toBe('upstream warning for [REDACTED_EMAIL]');

    const temporalLogger = createTemporalWorkerLogger('info');
    temporalLogger.info('temporal log', {
      traceId,
      password: 'hidden',
      workflowId: 'wf-1',
    });
    expect(infoSpy).toHaveBeenCalledTimes(2);
    const temporalLine = JSON.parse(infoSpy.mock.calls[1]![0] as string) as Record<string, unknown>;
    expect(temporalLine['traceId']).toBe(traceId);
    expect(temporalLine['password']).toBe('[REDACTED]');
    expect(temporalLine['workflowId']).toBe('wf-1');

    infoSpy.mockRestore();
    errSpy.mockRestore();
  });
});
