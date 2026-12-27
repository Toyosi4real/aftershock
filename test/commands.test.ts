import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandsFor } from '../src/commands.ts';
import { repo } from './helpers.ts';

test('Go tests at the top of a module run in that folder', async (t) => {
  const { root, project } = await repo(t, {
    'go.mod': 'module example.com/top\n\ngo 1.22\n',
    'top.go': 'package top\n\nfunc One() int { return 1 }\n',
    'top_test.go': 'package top\n\nimport "testing"\n\nfunc TestOne(t *testing.T) { One() }\n',
    'deep/go.mod': 'module example.com/deep\n\ngo 1.22\n',
    'deep/deep.go': 'package deep\n\nfunc Two() int { return 2 }\n',
    'deep/deep_test.go': 'package deep\n\nimport "testing"\n\nfunc TestTwo(t *testing.T) { Two() }\n'
  });
  const tests = (await project.facts()).nodes.filter((n) => n.kind === 'test');
  assert.deepEqual(commandsFor(root, tests).sort(), ["(cd deep && go test . -run '^(TestTwo)$')", "go test . -run '^(TestOne)$'"]);
});
