#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';

function usage() {
  console.error('Usage: node tools/classify-support-message.mjs --library tools/support-action-library.example.json --message "..." [--subject "..."]');
  process.exit(1);
}

const args = process.argv.slice(2);
const getArg = (name, fallback = null) => {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return fallback;
  return args[idx + 1];
};

const libraryPath = getArg('--library', 'tools/support-action-library.example.json');
const message = getArg('--message');
const subject = getArg('--subject', '');

if (!message) usage();

const text = `${subject} ${message}`.toLowerCase();

const tokens = text
  .split(/[^a-z0-9]+/i)
  .filter(Boolean);
const tokenSet = new Set(tokens);

const readLibrary = async () => {
  const abs = path.resolve(libraryPath);
  const raw = await fs.readFile(abs, 'utf8');
  return JSON.parse(raw);
}

const scoreAction = (action) => {
  let score = 0;
  const negatives = [];

  const reScore = (pattern, bump, sourceText, matches) => {
    try {
      const re = new RegExp(pattern, 'i');
      if (re.test(sourceText)) {
        score += bump;
        matches.push(pattern);
      }
    } catch {
      // Ignore invalid regex patterns in library.
    }
  };

  const matchers = action.matchers || {};
  const keywordWeight = 0.15;
  const subjectWeight = 0.35;
  const bodyWeight = 0.45;
  const negWeight = 0.25;

  const hits = { subject: [], body: [], keywords: [] };

  (matchers.subjectRegex || []).forEach((pattern) => reScore(pattern, subjectWeight, subject, hits.subject));
  (matchers.bodyRegex || []).forEach((pattern) => reScore(pattern, bodyWeight, message, hits.body));

  for (const keyword of matchers.keywords || []) {
    const normalizedKeyword = keyword.toLowerCase();
    if (normalizedKeyword.includes(' ') ? text.includes(normalizedKeyword) : tokenSet.has(normalizedKeyword)) {
      score += keywordWeight;
      hits.keywords.push(keyword);
    }
  }

  for (const neg of matchers.negativeSignals || []) {
    const normalizedNegative = neg.toLowerCase();
    if (normalizedNegative.includes(' ') ? text.includes(normalizedNegative) : tokenSet.has(normalizedNegative)) {
      score -= negWeight;
      negatives.push(neg);
    }
  }

  return {
    id: action.id,
    title: action.title,
    summary: action.summary,
    score: Number(score.toFixed(3)),
    matched: {
      subject: hits.subject,
      body: hits.body,
      keywords: hits.keywords,
      negatives
    },
    response: action.response,
    workflow: action.workflow,
    priority: action.priority || 'low'
  };
};

const main = async () => {
  const lib = await readLibrary();
  const entries = lib.actions || [];
  const scored = entries
    .map((a) => scoreAction(a))
    .sort((a, b) => b.score - a.score);

  const top = scored[0];
  const threshold = lib.confidenceThreshold ?? 0.6;

  const result = {
    selected: top?.id || null,
    score: top?.score || 0,
    passed: Boolean(top && top.score >= threshold),
    threshold,
    top,
    ranking: scored
      .slice(0, 5)
      .map((entry) => ({ id: entry.id, score: entry.score, priority: entry.priority })),
    library: lib.name || path.basename(libraryPath),
  };

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
};

main().catch((err) => {
  console.error('Classifier failed:', err.message);
  process.exit(1);
});
