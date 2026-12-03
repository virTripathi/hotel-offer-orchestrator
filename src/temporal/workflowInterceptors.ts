import { defaultPayloadConverter, type Headers } from '@temporalio/common';
import type { WorkflowInterceptorsFactory } from '@temporalio/workflow';

const TRACE_HEADER = 'x-tracing-id';

function decodeTraceId(headers: Headers): string | undefined {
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

export const interceptors: WorkflowInterceptorsFactory = () => {
  let workflowTraceId: string | undefined;

  return {
    inbound: [
      {
        execute(input, next) {
          workflowTraceId = decodeTraceId(input.headers);
          return next(input);
        },
      },
    ],
    outbound: [
      {
        scheduleActivity(input, next) {
          if (workflowTraceId && !input.headers[TRACE_HEADER]) {
            input.headers[TRACE_HEADER] = defaultPayloadConverter.toPayload(workflowTraceId);
          }
          return next(input);
        },
        getLogAttributes(input, next) {
          const base = next(input);
          return workflowTraceId ? { ...base, traceId: workflowTraceId } : base;
        },
      },
    ],
  };
};
