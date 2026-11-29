#!/usr/bin/env node

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { summarizeRun } from './run.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const runner = path.join(here, 'run.mjs');

function parseRepeatArgs(argv) {
  let runs = 3;
  const runnerArgs = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--runs') runs = Number(argv[++index]);
    else runnerArgs.push(argv[index]);
  }
  if (!Number.isInteger(runs) || runs < 2 || runs > 50) {
    throw new Error('--runs must be an integer from 2 to 50');
  }
  return { runs, runnerArgs };
}

function runOnce(runnerArgs, trial) {
  return new Promise((resolve, reject) => {
    process.stdout.write(`\n[repeat] trial ${trial}\n`);
    const child = spawn(process.execPath, [runner, ...runnerArgs], {
      cwd: here,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stdout += text;
      process.stdout.write(text);
    });
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderr += text;
      process.stderr.write(text);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`Trial ${trial} exited ${code}: ${stderr.trim() || stdout.trim()}`));
        return;
      }
      const match = stdout.match(/^Results:\s+(.+)$/m);
      if (!match) {
        reject(new Error(`Trial ${trial} did not report a results directory`));
        return;
      }
      resolve(path.resolve(match[1].trim()));
    });
  });
}

function resultFiles(root) {
  const files = [];
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const resolved = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(resolved);
      else if (entry.name === 'result.json') files.push(resolved);
    }
  };
  visit(path.join(root, 'tasks'));
  return files.sort();
}

function aggregateResults(results, runRoots) {
  const grouped = {};
  for (const result of results) {
    const taskId = String(result.task_id);
    (grouped[taskId] ||= []).push(result);
  }
  return {
    run_count: runRoots.length,
    task_result_count: results.length,
    run_roots: runRoots,
    aggregate: summarizeRun(results),
    per_task: Object.fromEntries(
      Object.entries(grouped).map(([taskId, taskResults]) => [taskId, summarizeRun(taskResults)]),
    ),
  };
}

function loadAggregate(runRoots) {
  const results = runRoots.flatMap((root) => resultFiles(root)
    .map((file) => JSON.parse(fs.readFileSync(file, 'utf8'))));
  return aggregateResults(results, runRoots);
}

function timestamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

async function main() {
  const options = parseRepeatArgs(process.argv.slice(2));
  const roots = [];
  for (let trial = 1; trial <= options.runs; trial += 1) {
    roots.push(await runOnce(options.runnerArgs, trial));
  }
  const aggregate = {
    created_at: new Date().toISOString(),
    command: [process.execPath, runner, ...options.runnerArgs],
    ...loadAggregate(roots),
  };
  const outputDir = path.join(here, 'results', 'aggregates', timestamp());
  fs.mkdirSync(outputDir, { recursive: true });
  const output = path.join(outputDir, 'summary.json');
  fs.writeFileSync(output, JSON.stringify(aggregate, null, 2) + '\n');
  console.log(`\nAggregate: ${output}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`repeat benchmark failed: ${error.message}`);
    process.exitCode = 1;
  });
}

export { aggregateResults, loadAggregate, parseRepeatArgs };
