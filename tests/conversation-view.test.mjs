import test from 'node:test';
import assert from 'node:assert/strict';
import { filterConversationMessages } from '../frontend/src/modules/gateway-usage.ts';

test('conversation view hides empty legacy messages and non-text placeholders without changing saved logs', () => {
  const messages = [
    { role: 'assistant', content: '' },
    { role: 'tool', content: ' \n\t' },
    { role: 'user', content: '[非文本内容未保存][非文本内容未保存]' },
    { role: 'assistant', content: '', tools: [{ name: ' ', arguments: '' }] },
    { role: 'user', content: '真实问题[非文本内容未保存]' },
    { role: 'assistant', content: '', reasoning: '分析过程' },
    { role: 'assistant', content: '', tools: [{ name: 'lookup', arguments: '{"id":1}' }] },
  ];
  const original = structuredClone(messages);
  assert.deepEqual(filterConversationMessages(messages), messages.slice(4));
  assert.deepEqual(filterConversationMessages([{ role: 'assistant', content: null }, { role: 'tool' }]), []);
  assert.deepEqual(messages, original);
});

test('role filters keep user input and AI history plus current replies in order, with an empty result for missing roles', () => {
  const messages = [
    { role: 'system', content: '系统规则' },
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: '历史回答' },
    { role: 'tool', content: '工具结果' },
    { role: 'user', content: '第二问' },
    { role: 'assistant', content: '本次回答' },
  ];
  assert.deepEqual(filterConversationMessages(messages, 'all'), messages);
  assert.deepEqual(filterConversationMessages(messages, 'user'), [messages[1], messages[4]]);
  assert.deepEqual(filterConversationMessages(messages, 'assistant'), [messages[2], messages[5]]);
  assert.deepEqual(filterConversationMessages([messages[0]], 'user'), []);
});
