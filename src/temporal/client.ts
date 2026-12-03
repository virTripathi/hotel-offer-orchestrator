import { randomUUID } from 'node:crypto';
import {
  ApplicationFailure,
  Client,
  Connection,
  isGrpcDeadlineError,
  isGrpcServiceError,
  ServiceError,
  WorkflowFailedError,
} from '@temporalio/client';
import type { AppConfig } from '../config.js';
import { ServiceUnavailableError } from '../middleware/errorHandler.js';
import type { HotelAggregationResult } from '../types.js';
import { connectWithRetry } from './connect.js';
import type { aggregateHotelsWorkflow } from './workflows.js';

export interface TemporalOfferClient {
  aggregateHotels(city: string): Promise<HotelAggregationResult>;
  healthCheck(): Promise<boolean>;
  close?(): Promise<void>;
}

export function mapTemporalError(err: unknown, city: string): unknown {
  if (err instanceof WorkflowFailedError) {
    if (
      err.cause instanceof ApplicationFailure &&
      err.cause.type === 'AllSuppliersUnavailableError'
    ) {
      console.warn(
        JSON.stringify({
          level: 'warn',
          message: 'All hotel suppliers unavailable during workflow',
          city,
        }),
      );
      return new ServiceUnavailableError(err.cause.message, 'ALL_SUPPLIERS_UNAVAILABLE');
    }

    console.error(
      JSON.stringify({
        level: 'error',
        message: 'Temporal workflow execution failed',
        city,
        error: err.cause?.message ?? err.message,
      }),
    );
    return new ServiceUnavailableError('Hotel aggregation workflow failed', 'WORKFLOW_FAILED');
  }

  if (err instanceof ServiceError || isGrpcServiceError(err) || isGrpcDeadlineError(err)) {
    console.error(
      JSON.stringify({
        level: 'error',
        message: 'Temporal service unavailable or timed out',
        city,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return new ServiceUnavailableError(
      'Temporal orchestration service is unavailable',
      'TEMPORAL_UNAVAILABLE',
    );
  }

  return err;
}

export function createTemporalOfferClientFromClient(
  client: Pick<Client, 'workflow' | 'workflowService'>,
  cfg: Pick<AppConfig, 'temporalTaskQueue'>,
  closeFn?: () => Promise<void>,
): TemporalOfferClient {
  return {
    async aggregateHotels(city: string): Promise<HotelAggregationResult> {
      try {
        return await client.workflow.execute<typeof aggregateHotelsWorkflow>(
          'aggregateHotelsWorkflow',
          {
            taskQueue: cfg.temporalTaskQueue,
            workflowId: `hotel-agg-${city}-${randomUUID()}`,
            workflowExecutionTimeout: '15s',
            args: [{ city }],
          },
        );
      } catch (err) {
        throw mapTemporalError(err, city);
      }
    },

    async healthCheck(): Promise<boolean> {
      try {
        await client.workflowService.getSystemInfo({});
        return true;
      } catch {
        return false;
      }
    },

    async close(): Promise<void> {
      await closeFn?.();
    },
  };
}

export async function createTemporalOfferClient(cfg: AppConfig): Promise<TemporalOfferClient> {
  const connection = await connectWithRetry(
    () => Connection.connect({ address: cfg.temporalAddress }),
    'Temporal Client Connection',
  );
  const client = new Client({ connection, namespace: cfg.temporalNamespace });
  return createTemporalOfferClientFromClient(client, cfg, () => connection.close());
}
