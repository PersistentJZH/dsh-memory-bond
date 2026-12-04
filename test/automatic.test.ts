import assert from 'node:assert/strict'
import test from 'node:test'
import { containsCredential, refusesAutomaticMemory, skipsAutomaticMemory } from '../src/automatic.ts'

test('explicit vetoes, credentials and oversized inputs are excluded before extraction', () => {
  for (const quote of ['不要保存这条', "Please don't retain this", '我的密码 abc', 'API key: abcd', 'x'.repeat(32_001)])
    assert.equal(skipsAutomaticMemory(quote), true)
  assert.equal(refusesAutomaticMemory('今天的内容不要记'), true)
  assert.equal(refusesAutomaticMemory('x'.repeat(32_001)), false)
})

test('wording, duration and subjects are left to the model to interpret in context', () => {
  for (const quote of ['例如这个任务先跳过，但今后的手册要写出例外。', '这次先给我画图。', '小组长的轮换周期为三周。'])
    assert.equal(skipsAutomaticMemory(quote), false)
})

test('a reference to cryptography leaves independent credential and privacy checks intact', () => {
  for (const text of ['我的专业是密码学。', '我研究密码学', '密码学']) {
    assert.equal(containsCredential(text), false)
    assert.equal(skipsAutomaticMemory(text), false)
  }
  for (const text of ['我研究密码学。我的密码是青石九号', '我的密码学生九号', '密码学：青石九号',
    '我研究密码学。口令为青石九号', '密码学。API key: example', '密码学，github_pat_1234567890abcdefghijk']) {
    assert.equal(containsCredential(text), true)
    assert.equal(skipsAutomaticMemory(text), true)
  }
  assert.equal(skipsAutomaticMemory('我研究密码学。不要记录。'), true)
})
