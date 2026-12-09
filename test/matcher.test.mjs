import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const matcherFile = new URL('../.github/kova-matcher.json', import.meta.url);
const matcherDocument = JSON.parse(await readFile(matcherFile, 'utf8'));

function selectKovaMatcher(document) {
  assert.ok(Array.isArray(document.problemMatcher), 'problemMatcher must be an array');
  const matches = document.problemMatcher.filter((entry) => entry?.owner === 'kova');
  assert.equal(matches.length, 1, 'exactly one problem matcher must have owner "kova"');
  return matches[0];
}

const kovaMatcher = selectKovaMatcher(matcherDocument);

function compilePatterns(definition) {
  assert.ok(Array.isArray(definition.pattern), 'pattern must be an array');
  assert.ok(definition.pattern.length > 1, 'Kova diagnostics use a header and a location line');

  return definition.pattern.map((pattern, index) => {
    assert.ok(pattern && typeof pattern === 'object', `pattern[${index}] must be an object`);
    assert.equal(typeof pattern.regexp, 'string', `pattern[${index}].regexp must be a string`);

    let regexp;
    assert.doesNotThrow(() => {
      regexp = new RegExp(pattern.regexp);
    }, `pattern[${index}].regexp must compile`);

    return { ...pattern, regexp };
  });
}

const patterns = compilePatterns(kovaMatcher);
const TEXT_FIELDS = ['file', 'severity', 'code', 'message'];
const NUMBER_FIELDS = ['line', 'column', 'endLine', 'endColumn'];

function applyPattern(pattern, match, base) {
  const issue = { ...base };

  for (const field of [...TEXT_FIELDS, ...NUMBER_FIELDS]) {
    const capture = pattern[field];

    if (typeof capture === 'number') {
      const value = match[capture];
      if (value === undefined) continue;
      issue[field] = NUMBER_FIELDS.includes(field) ? Number(value) : value;
    } else if (typeof capture === 'string') {
      issue[field] = capture;
    }
  }

  return issue;
}

// Mirrors the GitHub runner's IssueMatcher: patterns accumulate in order and a
// missing follow-up line discards the partial match. Retry the same line after
// clearing that state so an adjacent header can start a fresh diagnostic.
function createMatcher() {
  const state = patterns.map(() => null);

  function reset() {
    state.fill(null);
  }

  function match(line) {
    let index = state.findIndex((partial) => partial === null);

    if (index === -1) {
      reset();
      index = 0;
    }

    const pattern = patterns[index];
    const result = pattern.regexp.exec(line);

    if (result === null) {
      if (index === 0) return null;
      state[index - 1] = null;
      return match(line);
    }

    const issue = applyPattern(pattern, result, index === 0 ? {} : state[index - 1]);
    state[index] = issue;

    if (index !== patterns.length - 1) return null;

    reset();
    return issue;
  }

  return { match, reset };
}

function annotate(lines) {
  const matcher = createMatcher();
  const issues = [];

  for (const line of lines) {
    const issue = matcher.match(line);
    if (issue !== null) issues.push(issue);
  }

  return issues;
}

test('ships a compilable Kova problem matcher', () => {
  assert.equal(kovaMatcher.owner, 'kova');
  assert.equal(patterns.length, 2);
  assert.equal(patterns[0].severity, 1);
  assert.equal(patterns[0].code, 2);
  assert.equal(patterns[0].message, 3);
  assert.equal(patterns[1].file, 1);
  assert.equal(patterns[1].line, 2);
  assert.equal(patterns[1].column, 3);
  assert.notEqual(patterns[0].loop, true);
  assert.notEqual(patterns[1].loop, true);
});

test('captures two diagnostics separated by source context', () => {
  const issues = annotate([
    'error[E0202]: type mismatch in initializer of `x`: expected i64, found String',
    '  --> src/type-check.kova:2:18',
    '  |',
    '2 |     let x: i64 = "not a number"',
    '  |                  ^^^^^^^^^^^^^^ expected i64',
    '  = note: error[E9999]: source text is not a diagnostic header',
    'warning[W0921]: declaration annotations must occupy separate lines',
    '  --> src/annotations.kova:8:5',
    '  |',
    '8 | @first @second fn main() {}',
    '  | ^^^^^^^^^^^^^',
    '  = hint: put each @annotation and the declaration on its own line',
  ]);

  assert.deepEqual(issues, [
    {
      severity: 'error',
      code: 'E0202',
      message: 'type mismatch in initializer of `x`: expected i64, found String',
      file: 'src/type-check.kova',
      line: 2,
      column: 18,
    },
    {
      severity: 'warning',
      code: 'W0921',
      message: 'declaration annotations must occupy separate lines',
      file: 'src/annotations.kova',
      line: 8,
      column: 5,
    },
  ]);
});

test('captures Windows paths, optional codes, variable gutters, and CRLF', () => {
  const issues = annotate([
    'warning: declaration annotations must occupy separate lines\r',
    '     --> C:\\Kova Workspace\\src\\annotations.kova:1000:42\r',
  ]);

  assert.deepEqual(issues, [
    {
      severity: 'warning',
      message: 'declaration annotations must occupy separate lines',
      file: 'C:\\Kova Workspace\\src\\annotations.kova',
      line: 1000,
      column: 42,
    },
  ]);
  assert.equal(Object.hasOwn(issues[0], 'code'), false);
});

test('captures error and warning headers', () => {
  for (const severity of ['error', 'warning']) {
    const code = severity === 'error' ? 'E0001' : 'W0001';
    const issues = annotate([
      `${severity}[${code}]: ${severity} message`,
      '  --> src/severity.kova:3:4',
    ]);

    assert.deepEqual(issues, [
      {
        severity,
        code,
        message: `${severity} message`,
        file: 'src/severity.kova',
        line: 3,
        column: 4,
      },
    ]);
  }
});

test('does not let note or help context consume a real diagnostic', () => {
  const issues = annotate([
    'help: choose a target from the list',
    '  --> docs/targets.txt:14:1',
    'note: the selected target is cached',
    '  --> docs/cache.txt:7:3',
    'error[E0202]: recovered after context',
    '  --> src/recovered.kova:2:3',
  ]);

  assert.deepEqual(issues, [
    {
      severity: 'error',
      code: 'E0202',
      message: 'recovered after context',
      file: 'src/recovered.kova',
      line: 2,
      column: 3,
    },
  ]);
});

test('preserves Unicode in paths and messages', () => {
  const issues = annotate([
    'error[E0420]: unexpected character `界`',
    '  --> src/日本語.kova:3:14',
  ]);

  assert.deepEqual(issues, [
    {
      severity: 'error',
      code: 'E0420',
      message: 'unexpected character `界`',
      file: 'src/日本語.kova',
      line: 3,
      column: 14,
    },
  ]);
});

test('emits only after the location line arrives', () => {
  const matcher = createMatcher();

  assert.equal(matcher.match('error[E0202]: header first'), null);
  assert.deepEqual(matcher.match('  --> src/order.kova:1:2'), {
    severity: 'error',
    code: 'E0202',
    message: 'header first',
    file: 'src/order.kova',
    line: 1,
    column: 2,
  });
});

test('retries an adjacent diagnostic header when a location is pending', () => {
  const issues = annotate([
    'error[E0001]: header without its location',
    'warning[W0002]: adjacent header takes over',
    '  --> src/adjacent.kova:12:7',
  ]);

  assert.equal(issues.length, 1);
  assert.deepEqual(issues[0], {
    severity: 'warning',
    code: 'W0002',
    message: 'adjacent header takes over',
    file: 'src/adjacent.kova',
    line: 12,
    column: 7,
  });
});

test('ignores ordinary output and incomplete diagnostic lookalikes', () => {
  const issues = annotate([
    'Compiling kova v0.4.3',
    '   Finished dev profile in 1.2s',
    'help: see the compiler documentation',
    'error[E0202]: header without a location',
    '  |',
    '2 | error[E9999]: source text that resembles a header',
    '  | ^^^',
    '  = note: warning[W9999]: notes are not headers',
    '  --> src/lonely.kova:3:9',
    '  --> file 9 (bytes 2..4) unavailable',
    'warning: no location follows either',
  ]);

  assert.deepEqual(issues, []);
});

test('does not treat source excerpts as diagnostics', () => {
  const issues = annotate([
    '1 | error[E0202]: this is source text',
    '2 |   --> src/fake.kova:1:1',
    '  | ^^^',
  ]);

  assert.deepEqual(issues, []);
});

test('discards an interrupted sequence and recovers at the next diagnostic', () => {
  const issues = annotate([
    'error[E0001]: interrupted before its location',
    'some ordinary compiler output',
    'error[E0002]: recovered diagnostic',
    '  --> src/recovered.kova:7:11',
  ]);

  assert.deepEqual(issues, [
    {
      severity: 'error',
      code: 'E0002',
      message: 'recovered diagnostic',
      file: 'src/recovered.kova',
      line: 7,
      column: 11,
    },
  ]);
});

test('recovers after a malformed location line', () => {
  const issues = annotate([
    'warning[W0001]: interrupted by a malformed location',
    '  --> src/malformed.kova',
    'warning[W0002]: recovered after the interruption',
    '  --> src/recovered.kova:1:2',
  ]);

  assert.deepEqual(issues, [
    {
      severity: 'warning',
      code: 'W0002',
      message: 'recovered after the interruption',
      file: 'src/recovered.kova',
      line: 1,
      column: 2,
    },
  ]);
});
