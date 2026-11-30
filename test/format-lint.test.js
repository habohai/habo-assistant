import assert from 'node:assert/strict'
import test from 'node:test'
import { lintLayout } from '../lib/index.js'

const rules = text => lintLayout(text).map(violation => violation.rule)

test('a short structured reply is clean', () => {
  const text = ['结论：构建失败在 docker login。', '', '- docker_login 返回 401', '- 后续步骤全部跳过', '', '需要你确认换新 token。'].join('\n')
  assert.deepEqual(rules(text), [])
})

test('a reply over 300 characters is reported', () => {
  // One long paragraph breaks two rules at once, and both are worth seeing.
  assert.deepEqual(rules('字'.repeat(301)), ['too-long', 'unbroken-paragraph'])
})

test('a paragraph over 120 characters without a break is reported', () => {
  const paragraph = '这是一句没有任何分段的说明'.repeat(12)
  assert.ok(paragraph.length > 120)
  assert.deepEqual(rules(paragraph), ['unbroken-paragraph'])
})

test('bullets are not counted as one long paragraph', () => {
  const text = ['- ' + '甲'.repeat(60), '- ' + '乙'.repeat(60), '- ' + '丙'.repeat(60)].join('\n')
  assert.deepEqual(rules(text), [])
})

test('a code block wrapping three status lines is reported', () => {
  const text = ['状态：', '', '```text', '#5662 已失败结束', '构建队列为空', '```'].join('\n')
  assert.deepEqual(rules(text), ['tiny-code-block'])
})

test('a code block with real log content is not reported', () => {
  const body = ['#5662 已失败结束', '构建队列为空', 'docker login 返回 401', 'build 跳过', 'push 跳过'].join('\n')
  const text = ['```text', body, '```'].join('\n')
  assert.deepEqual(rules(text), [])
})

test('prose inside a fence does not count as an unbroken paragraph', () => {
  // The paragraph rule skips fenced content; the fence itself is still judged on
  // its own (one long line is a small block), which is a separate rule.
  const text = ['```text', 'x'.repeat(200), 'line 2', 'line 3', 'line 4', '```'].join('\n')
  assert.deepEqual(rules(text), [])
})

test('empty text is never reported', () => {
  assert.deepEqual(rules(''), [])
  assert.deepEqual(rules('   '), [])
})
