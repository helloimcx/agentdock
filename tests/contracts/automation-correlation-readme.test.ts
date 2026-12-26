import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

test('README New describes automation execution and delivery correlation', () => {
  const readme = readFileSync(join(process.cwd(), 'README.md'), 'utf8');
  const start = readme.indexOf('\n## New\n');
  assert.notEqual(start, -1, 'README must keep its New section');
  const afterStart = readme.slice(start + '\n## New\n'.length);
  const nextSection = afterStart.search(/^## /m);
  const newSection = nextSection === -1 ? afterStart : afterStart.slice(0, nextSection);

  assert.match(newSection, /自动化详情.*ACP.*执行.*投递/s);
});
