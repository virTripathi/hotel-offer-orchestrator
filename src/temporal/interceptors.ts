import type { ClientInterceptors, WorkflowClientInterceptor } from '@temporalio/client';
import { defaultPayloadConverter, type Headers } from '@temporalio/common';
import type { ActivityInterceptorsFactory } from '@temporalio/worker';
import { getTraceId, runWithTraceContext, TRACE_HEADER } from '../observability/traceContext.js';

function attachTraceHeader(headers: Headers): void {
  const traceId = getTraceId();
  if (traceId && !headers[TRACE_HEADER]) {
    headers[TRACE_HEADER] = defaultPayloadConverter.toPayload(traceId);
  }
}

function decodeActivityTraceId(headers: Headers): string | undefined {
  const payload = headers[TRACE_HEADER];
  if (!payload) {
    return undefined;
  }
  try {
    const value = defaultPayloadConverter.fromPayload<unknown>(payload);
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

export function createTracingClientInterceptors(): ClientInterceptors {
  const workflowInterceptor: WorkflowClientInterceptor = {
    start(input, next) {
      attachTraceHeader(input.headers);
      return next(input);
    },
    startWithDetails(input, next) {
      attachTraceHeader(input.headers);
      return next(input);
    },
    signalWithStart(input, next) {
      attachTraceHeader(input.headers);
      return next(input);
    },
    startUpdateWithStart(input, next) {
      attachTraceHeader(input.workflowStartHeaders);
      attachTraceHeader(input.updateHeaders);
      return next(input);
    },
  };

  return {
    workflow: [workflowInterceptor],
  };
}

export const createTracingActivityInterceptor: ActivityInterceptorsFactory = () => {
  let activityTraceId: string | undefined;

  return {
    inbound: {
      execute(input, next) {
        activityTraceId = decodeActivityTraceId(input.headers);
        return activityTraceId
          ? runWithTraceContext(activityTraceId, () => next(input))
          : next(input);
      },
    },
    outbound: {
      getLogAttributes(input, next) {
        const base = next(input);
        return activityTraceId ? { ...base, traceId: activityTraceId } : base;
      },
    },
  };
};
