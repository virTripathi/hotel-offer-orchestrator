import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { bundleWorkflowCode } from '@temporalio/worker';

async function buildWorkflowBundle(): Promise<void> {
  const workflowsPath = fileURLToPath(new URL('./workflows.js', import.meta.url));
  const outPath = fileURLToPath(new URL('./workflow-bundle.js', import.meta.url));
  const { code } = await bundleWorkflowCode({ workflowsPath });
  await writeFile(outPath, code, 'utf8');
  console.info(
    JSON.stringify({
      level: 'info',
      message: 'Pre-bundled Temporal workflows',
      outPath,
    }),
  );
}

buildWorkflowBundle().catch((err) => {
  console.error(
    JSON.stringify({
      level: 'error',
      message: 'Failed to bundle Temporal workflows',
      error: err instanceof Error ? err.message : String(err),
    }),
  );
  process.exit(1);
});
