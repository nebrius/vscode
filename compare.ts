/* eslint-disable header/header */
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

const ROOT_DIR = import.meta.dirname;
// Each configuration's time is its fastest run, and more runs give it more
// chances to run undisturbed. Oxlint runs take seconds, so they run 11 times.
// ESLint runs take far longer (nearly two hours for eslint-plugin-import on
// Kibana), so they run 5 times.
const OXLINT_RUNS = Number(process.env.OXLINT_RUNS) || 11;
const ESLINT_RUNS = Number(process.env.ESLINT_RUNS) || 5;
// The machine has 128 GB, and this leaves 32 GB for everything else.
const HEAP_MB = Number(process.env.HEAP_MB) || 96_000;
const SKIP_ESLINT = process.env.SKIP_ESLINT === '1';

function formatDuration(duration: number) {
  const roundedDuration = Math.round(duration * 10) / 10;
  return `${roundedDuration.toLocaleString().padStart(8, ' ')}ms`;
}

function formatCount(count: number) {
  return count.toLocaleString().padStart(10, ' ');
}

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

type RunResult = {
  duration: number;
  count: number;
};

type ConfigResult = RunResult & {
  // The median run, printed beside the fastest to show how typical runs compare.
  median: number;
};

// Returns the fastest of one configuration's runs, and prints how the others
// compare. Noise in a benchmark almost only slows a run down, so the fastest
// run is the one least affected by it, the reasoning in the documentation of
// Python's timeit: https://docs.python.org/3/library/timeit.html
function summarizeRuns(label: string, runs: RunResult[]): ConfigResult {
  const counts = runs.map((run) => run.count);
  const minCount = Math.min(...counts);
  const maxCount = Math.max(...counts);
  if (minCount !== maxCount) {
    console.warn(
      `  ${label}: non-deterministic error count across runs (range ${minCount}-${maxCount})`
    );
  }
  const durations = runs.map((run) => run.duration);
  const fastest = Math.min(...durations);
  const typical = median(durations);
  console.log(
    `  ${label}: fastest ${formatDuration(fastest).trim()}, median ${formatDuration(typical).trim()} (+${(((typical - fastest) / fastest) * 100).toFixed(1)}%), slowest ${formatDuration(Math.max(...durations)).trim()}`
  );
  return { duration: fastest, count: minCount, median: typical };
}

// One row of the summary table: the fastest run minus the baseline's fastest,
// which is the reported time, and the same for the medians.
function formatRow(name: string, result: ConfigResult, baseline: ConfigResult) {
  return `${name.padEnd(21)}| ${formatCount(result.count)} | ${formatDuration(result.duration - baseline.duration)} | ${formatDuration(result.median - baseline.median)} |`;
}

function runOxlintOnce({ config, code }: { config: string; code: string }): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const proc = spawn(
      join(ROOT_DIR, 'node_modules/.bin/oxlint'),
      ['-c', config, '--format', 'json', 'src'],
      {
        cwd: ROOT_DIR,
        env: {
          ...process.env,
          NODE_OPTIONS: `--max-old-space-size=${HEAP_MB}`,
        },
      }
    );

    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    proc.on('error', reject);

    proc.on('close', (exitCode) => {
      const duration = performance.now() - start;
      // oxlint returns exit code 1 when diagnostics are reported, which is expected.
      if (exitCode !== 0 && exitCode !== 1) {
        return reject(
          new Error(
            `oxlint exited with code ${exitCode} for config ${config}\nstderr:\n${stderr}\nstdout:\n${stdout.slice(0, 2000)}`
          )
        );
      }

      let parsed: { diagnostics?: Array<{ code?: string }> };
      try {
        parsed = JSON.parse(stdout);
      } catch (err) {
        return reject(
          new Error(
            `Failed to parse oxlint JSON output for ${config}: ${(err as Error).message}\nFirst 2kb:\n${stdout.slice(0, 2000)}`
          )
        );
      }

      const diagnostics = parsed.diagnostics ?? [];
      let count = 0;
      for (const diag of diagnostics) {
        if (diag.code === code) {
          count++;
        }
      }
      resolve({ duration, count });
    });
  });
}

async function runOxlint({
  label,
  config,
  code,
}: {
  label: string;
  config: string;
  code: string;
}): Promise<ConfigResult> {
  const runs: RunResult[] = [];
  for (let i = 0; i < OXLINT_RUNS; i++) {
    const run = await runOxlintOnce({ config, code });
    runs.push(run);
    console.log(
      `  (${new Date().toLocaleTimeString()}) ${label} run ${i + 1}/${OXLINT_RUNS}: ${formatDuration(run.duration).trim()} (${run.count} errors)`
    );
  }
  return summarizeRuns(label, runs);
}

function runESLintOnce({ config, ruleId }: { config: string; ruleId: string }): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const proc = spawn(
      join(ROOT_DIR, 'node_modules/.bin/eslint'),
      ['-c', config, '--format', 'json', 'src'],
      {
        cwd: ROOT_DIR,
        env: {
          ...process.env,
          NODE_OPTIONS: `--max-old-space-size=${HEAP_MB}`,
        },
      }
    );

    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    proc.on('error', reject);

    proc.on('close', (code) => {
      const duration = performance.now() - start;
      // eslint returns exit code 1 when diagnostics are reported, which is expected.
      if (code !== 0 && code !== 1) {
        return reject(
          new Error(
            `eslint exited with code ${code} for config ${config}\nstderr:\n${stderr}\nstdout:\n${stdout.slice(0, 2000)}`
          )
        );
      }

      let parsed: Array<{ errorCount?: number, messages: Array<{ ruleId?: string }> }>;
      try {
        parsed = JSON.parse(stdout);
      } catch (err) {
        return reject(
          new Error(
            `Failed to parse eslint JSON output for ${config}: ${(err as Error).message}\nFirst 2kb:\n${stdout.slice(0, 2000)}`
          )
        );
      }

      let count = 0;
      for (const result of parsed) {
        for (const message of result.messages) {
          if (message.ruleId === ruleId) {
            count++;
          }
        }
      }
      resolve({ duration, count });
    });
  });
}

async function runESLint({
  label,
  config,
  ruleId,
}: {
  label: string;
  config: string;
  ruleId: string;
}): Promise<ConfigResult> {
  const runs: RunResult[] = [];
  for (let i = 0; i < ESLINT_RUNS; i++) {
    const run = await runESLintOnce({ config, ruleId });
    runs.push(run);
    console.log(
      `  (${new Date().toLocaleTimeString()}) ${label} run ${i + 1}/${ESLINT_RUNS}: ${formatDuration(run.duration).trim()} (${run.count} errors)`
    );
  }
  return summarizeRuns(label, runs);
}

console.log(`Running Oxlint Baseline (no-debugger)`);
const oxlintBaselineResult = await runOxlint({
  label: 'Baseline',
  config: 'oxlint.perf.baseline.config.ts',
  code: 'eslint(no-debugger)',
});

console.log(`Running Oxlint built-in`);
const oxlintBuiltinResult = await runOxlint({
  label: 'Import',
  config: 'oxlint.perf.import.config.ts',
  code: 'import(no-cycle)',
});

console.log(`Running Fast Import (OxLint)`);
const oxlintFastImportResult = await runOxlint({
  label: 'Fast Import',
  config: 'oxlint.perf.fast-import.config.ts',
  code: 'import-integrity(no-cycle)',
});

if (SKIP_ESLINT) {
  console.log(`
                     | Count      | Fastest    | Median     |
---------------------|------------|------------|------------|
${formatRow('Oxlint builtin', oxlintBuiltinResult, oxlintBaselineResult)}
${formatRow('Fast import (Oxlint)', oxlintFastImportResult, oxlintBaselineResult)}`);
  process.exit(0);
}

console.log(`Running ESLint baseline`);
const eslintBaselineResult = await runESLint({
  label: 'Baseline',
  config: 'eslint.perf.baseline.config.mjs',
  ruleId: 'no-debugger',
});

console.log(`Running Fast Import (ESLint)`);
const eslintFastImportResult = await runESLint({
  label: 'Fast Import',
  config: 'eslint.perf.fast-import.config.mjs',
  ruleId: 'import-integrity/no-cycle',
});

console.log(`Running Import (ESLint)`);
const eslintImportResult = await runESLint({
  label: 'Import',
  config: 'eslint.perf.import.config.mjs',
  ruleId: 'import/no-cycle',
});

console.log(`Running Import X (ESLint)`);
const eslintImportXResult = await runESLint({
  label: 'Import X',
  config: 'eslint.perf.import-x.config.mjs',
  ruleId: 'import-x/no-cycle',
});

console.log(`
                     | Count      | Fastest    | Median     |
---------------------|------------|------------|------------|
${formatRow('Oxlint builtin', oxlintBuiltinResult, oxlintBaselineResult)}
${formatRow('Fast import (Oxlint)', oxlintFastImportResult, oxlintBaselineResult)}
${formatRow('Fast Import (ESLint)', eslintFastImportResult, eslintBaselineResult)}
${formatRow('Import (ESLint)', eslintImportResult, eslintBaselineResult)}
${formatRow('Import X (ESLint)', eslintImportXResult, eslintBaselineResult)}`);
