import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { bundleWorkflowCode } from '@temporalio/worker';
import { logger } from '../observability/logger.js';

async function buildWorkflowBundle(): Promise<void> {
  const workflowsPath = fileURLToPath(new URL('./workflows.js', import.meta.url));
  const workflowInterceptorPath = fileURLToPath(
    new URL('./workflowInterceptors.js', import.meta.url),
  );
  const outPath = fileURLToPath(new URL('./workflow-bundle.js', import.meta.url));
  const { code } = await bundleWorkflowCode({
    workflowsPath,
    workflowInterceptorModules: [workflowInterceptorPath],
  });
  await writeFile(outPath, code, 'utf8');
  logger.info('Pre-bundled Temporal workflows', { outPath });
}

buildWorkflowBundle().catch((err) => {
  logger.error('Failed to bundle Temporal workflows', { error: err });
  process.exit(1);
});
