import { describe, expect, it } from 'vitest';
import {
  groupMailByThread, mustProcessMessage, renderMailSummary, threadKeyOf,
} from './mail-summary.js';
import type { TeamMessage, TeamState } from './types.js';

let seq = 0;
function msg(patch: Partial<TeamMessage> = {}): TeamMessage {
  seq += 1;
  return { id: `m${seq}`, from: 'alice', to: 'lead', content: `消息 ${seq}`, ts: seq, ...patch };
}
function receipt(status: string, patch: Partial<TeamMessage> = {}): TeamMessage {
  return msg({ content: JSON.stringify({ type: 'task-receipt', taskId: 't1', status, error: '错误摘录', result: '结果摘录' }), ...patch });
}
const team = {
  teamId: 'default', name: 't', founderKey: 'lead', phase: 'open', seq: 1, createdAt: 1,
  members: [
    { key: 'lead', sessionId: 'sid-lead-full', role: 'lead', joinedAt: 1, lastSeen: 1 },
    { key: 'alice', sessionId: 'sid-alice-full', role: 'worker', duty: `负责${'非常长'.repeat(12)}任务`, joinedAt: 1, lastSeen: 1 },
  ],
  tasks: [{ id: 't1', title: '这是一个超过三十个字符的任务标题用于验证截断行为', prompt: '', status: 'in_progress', createdBy: 'lead', assignee: 'alice', attemptId: 'a', result: null, error: null, evidence: [], history: [], createdAt: 1, updatedAt: 1 }],
} as unknown as TeamState;

describe('v0.10.12-02 request observation masking', () => {
  const secret = 'REQUEST-ARG-MUST-NOT-LEAK';
  const request = (): TeamMessage => msg({
    id: 'request', from: 'alice', to: 'bob',
    content: JSON.stringify({ type: 'tool_request', requestId: 'req-1', tool: 'probe', args: { secret }, reason: secret }),
  });
  const placeholder = '[tool_request 审批门控帧]（审批前正文不可见）';

  it('masks request titles before clipping and keeps request groups fixed beside readable replies', () => {
    const parent = request();
    const reply = msg({ id: 'reply', from: 'bob', to: 'alice', replyTo: parent.id, content: 'reply is readable' });
    const summary = renderMailSummary({ messages: [parent, reply] });
    expect(summary.groups[0]?.title).toBe(placeholder);
    expect(summary.text).toContain(placeholder);
    expect(summary.text).toContain('reply is readable');
    expect(summary.text).not.toContain(secret);
    expect(summary.mustProcessCount).toBe(0);
  });

  it('uses the fixed placeholder for both live and persisted reply excerpts', () => {
    const parent = request();
    const live = msg({ replyTo: parent.id, content: 'live reply' });
    const persisted = msg({ replyTo: 'missing', replyToFrom: 'alice', replyToExcerpt: secret, content: 'persisted reply' });
    const summary = renderMailSummary({ messages: [live, persisted], history: [parent] });
    expect(summary.text).toContain(placeholder);
    expect(summary.text).toContain('[历史回复摘录已遮蔽]');
    expect(summary.text).not.toContain(secret);
  });

  it('does not change ordinary message titles', () => {
    expect(renderMailSummary({ messages: [msg({ content: 'ordinary title\nbody' })] }).groups[0]?.title).toBe('ordinary title');
  });
});

describe('v0.10.4 shared mail summary', () => {
  it('mail-summary-priority-budget-and-groups', () => {
    const messages = [
      msg({ content: '普通聊天' }), receipt('completed'), msg({ urgent: true, content: '加急' }),
      receipt('failed'), receipt('in_progress'), receipt('blocked'), msg({ interrupt: true, content: '纠偏' }),
      msg({ from: 'engine', content: '看门狗告警' }),
      msg({ content: JSON.stringify({ type: 'task-assignment', taskId: 't2', prompt: '派单' }) }),
      msg({ content: JSON.stringify({ type: 'lead-transfer' }) }),
      msg({ content: '第二条普通' }), msg({ content: '第三条普通' }),
    ];
    const summary = renderMailSummary({ messages, team });
    const body = summary.text.split('\n').filter((line) => line.startsWith('[须处理]'));
    expect(body[0]).toContain('纠偏');
    expect(body[1]).toContain('加急');
    expect(summary.text.indexOf('status=failed')).toBeLessThan(summary.text.indexOf('status=blocked'));
    expect(summary.text).toContain('其余');
    expect(summary.text).toContain('行动提示');
    expect(summary.text.length).toBeLessThanOrEqual(2500);
    const contentLines = summary.text.split('\n').filter((line) => line.startsWith('▸') || line.startsWith('[须处理]') || line.startsWith('其余'));
    expect(contentLines.length).toBeLessThanOrEqual(10);
    for (const line of contentLines) expect(line.length).toBeLessThanOrEqual(160);
  });

  it('summary-priority-and-low-priority-fallback', () => {
    const messages = [msg({ content: 'chat' }), receipt('completed'), receipt('failed'), msg({ urgent: true, content: '加急' }), msg({ interrupt: true, content: '纠偏' }), msg({ content: 'chat2' }), msg({ content: 'chat3' }), msg({ content: 'chat4' })];
    const summary = renderMailSummary({ messages });
    expect(summary.text.indexOf('纠偏')).toBeLessThan(summary.text.indexOf('加急'));
    expect(summary.text.indexOf('status=failed')).toBeLessThan(summary.text.indexOf('status=completed'));
    expect(summary.text).toContain('普通消息');
  });

  it('summary-source-index-no-regtoken', () => {
    const secret = 'regToken=supersecretvalue';
    const messages = [
      msg({ content: `alice ${secret}` }),
      msg({ id: 'sys', from: 'system', content: '系统消息' }),
      msg({ id: 'old', from: 'former', content: '历史消息' }),
      msg({ id: 'peer', from: 'peerA', content: 'peer 消息' }),
    ];
    const summary = renderMailSummary({ messages, team, peers: [{ name: 'peerA', sessionId: 'sid-peer-full' }] });
    expect(summary.text).not.toContain('supersecretvalue');
    expect(summary.text).not.toContain(secret);
    expect(summary.text).toContain('系统（无会话）');
    expect(summary.text).toContain('former（会话不可用）');
    expect(summary.text).toContain('sid-alice-full');
    expect(summary.text).toContain('sid-peer-full');
    expect(summary.text).toContain('ReadSession');
    expect(summary.text).toContain(`${`负责${'非常长'.repeat(12)}任务`.slice(0, 29)}…`);
    expect(summary.text.match(/alice（会话/g)?.length).toBe(1);
  });

  it('thread-key-task-reply-root-independent', () => {
    const root = msg({ id: 'root', content: '根消息首行' });
    const child = msg({ id: 'child', replyTo: 'root', content: '子消息' });
    const task = receipt('failed', { id: 'taskmsg', taskId: 't1', sourceTaskId: 't1' });
    expect(threadKeyOf(child, [root, child])).toBe('root');
    expect(threadKeyOf(task)).toBe('t1');
    expect(threadKeyOf(root)).toBe('root');
    const groups = groupMailByThread([child, root, task, msg({ id: 'independent' })], [root, child, task]);
    expect(groups.map((group) => group.key)).toEqual(['t1', 'root', 'independent']);
    expect(groups[1]?.messages.map((message) => message.id)).toEqual(['root', 'child']);
    expect(renderMailSummary({ messages: [child, root, task] }).text).toContain('▸ 任务 t1');
    expect(renderMailSummary({ messages: [child, root, task] }).text).toContain('▸ 线索 根消息首行');
  });

  it('thread-key-bad-chain-bounded', () => {
    const self = msg({ id: 'self', replyTo: 'self' });
    const a = msg({ id: 'a', replyTo: 'b' });
    const b = msg({ id: 'b', replyTo: 'a' });
    const missing = msg({ id: 'missing', replyTo: 'nope' });
    expect(threadKeyOf(self, [self])).toBe('self');
    expect(threadKeyOf(a, [a, b])).toBe('a');
    expect(threadKeyOf(b, [a, b])).toBe('b');
    expect(threadKeyOf(missing, [missing])).toBe('missing');
    const chain = Array.from({ length: 34 }, (_, i) => msg({ id: `c${i}`, replyTo: `c${i - 1}` }));
    expect(threadKeyOf(chain[33]!, chain)).toBe('c33');
    const groups = groupMailByThread([a, b, self, missing], [a, b, self, missing]);
    expect(new Set(groups.map((group) => group.key)).size).toBe(4);
  });

  it('summary-budget-preserves-all-rendered-high-priority-lines', () => {
    const senders = Array.from({ length: 9 }, (_, i) => `sender${i}`);
    const budgetTeam = { ...team, members: senders.map((key, i) => ({ key, sessionId: `sid-${i}-${'s'.repeat(220)}`, role: 'worker', joinedAt: 1, lastSeen: 1 })) } as unknown as TeamState;
    const messages = senders.map((from, i) => msg({ from, taskId: 't1', urgent: true, content: `HIGH-${i}-${'h'.repeat(180)}` }));
    const summary = renderMailSummary({ messages, team: budgetTeam });
    const highLines = summary.text.split('\n').filter((line) => line.startsWith('[须处理]'));
    expect(highLines).toHaveLength(9);
    for (let i = 0; i < 9; i += 1) expect(highLines[i]).toContain(`HIGH-${i}-`);
    expect(summary.text.length).toBeLessThanOrEqual(2500);
  });

  it('must-process-cancelled-provision-and-team-actions', () => {
    expect(mustProcessMessage(receipt('cancelled'))).toBe(true);
    expect(mustProcessMessage(msg({ content: JSON.stringify({ type: 'member-provision-receipt', state: 'ready' }) }))).toBe(true);
    for (const type of ['unblock-notice', 'shutdown-request', 'lead-transfer']) {
      expect(mustProcessMessage(msg({ content: JSON.stringify({ type }) }))).toBe(true);
    }
  });

  it('summary-banner-header-lines-and-high-priority-budget', () => {
    const messages = [
      msg({ interrupt: true, content: `纠偏${'x'.repeat(300)}` }),
      msg({ urgent: true, content: `加急${'y'.repeat(300)}` }),
      ...Array.from({ length: 20 }, (_, i) => msg({ content: `普通${i}${'z'.repeat(300)}` })),
    ];
    const summary = renderMailSummary({ messages, peers: Array.from({ length: 100 }, (_, i) => ({ name: `peer${i}`, sessionId: `sid-${i}-${'s'.repeat(100)}` })) });
    const lines = summary.text.split('\n');
    expect(lines[0]?.startsWith('⛔')).toBe(true);
    expect(lines[0]!.length).toBeLessThanOrEqual(160);
    expect(lines[1]?.startsWith('[zcode-crosschat]')).toBe(true);
    expect(lines[1]!.length).toBeLessThanOrEqual(160);
    const body = lines.filter((line) => line.startsWith('▸') || line.startsWith('[须处理]') || line.startsWith('其余'));
    expect(body.length).toBeLessThanOrEqual(10);
    expect(body.length).toBeGreaterThan(0);
    expect(body.filter((line) => line.startsWith('[须处理]'))).toHaveLength(2);
    expect(body.filter((line) => line.startsWith('[须处理]')).find((line) => line.includes('加急'))).toContain('y'.repeat(100));
    expect(summary.text).toContain('行动提示');
    expect(summary.text).toContain('其余 18 条普通消息');
    expect(summary.text.length).toBeLessThanOrEqual(2500);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(160);
  });

  it('must-process predicate excludes tool requests and ordinary chat', () => {
    expect(mustProcessMessage(msg())).toBe(false);
    expect(mustProcessMessage(msg({ urgent: true }))).toBe(true);
    expect(mustProcessMessage(receipt('in_progress'))).toBe(true);
    expect(mustProcessMessage(msg({ content: JSON.stringify({ type: 'tool_request' }) }))).toBe(false);
    expect(mustProcessMessage(msg({ content: JSON.stringify({ type: 'approval_request' }) }))).toBe(false);
  });

  it('F2 urgent unapproved tool_request body stays hidden in summaries and reply excerpts', () => {
    const request = msg({ id: 'request', urgent: true, content: JSON.stringify({
      type: 'tool_request', requestId: 'req-1', tool: 'shell', args: { command: 'SECRET-COMMAND' }, reason: 'SECRET-REASON',
    }) });
    const reply = msg({ id: 'reply', content: 'please handle', replyTo: request.id });
    const summary = renderMailSummary({ messages: [request, reply], history: [request, reply] });
    expect(mustProcessMessage(request)).toBe(false);
    expect(summary.mustProcessCount).toBe(0);
    expect(summary.text).toContain('[tool_request 审批门控帧]');
    expect(summary.text).not.toContain('req-1');
    expect(summary.text).not.toContain('SECRET-COMMAND');
    expect(summary.text).not.toContain('SECRET-REASON');
    expect(summary.text).toContain('回复 alice的[tool_request 审批门控帧]');
  });

  it('F3 multiple thread keys render as separate callable xc_read lines', () => {
    const summary = renderMailSummary({ messages: [msg({ id: 'one' }), msg({ id: 'two' })] });
    expect(summary.text).toContain('xc_read({scope:"inbox", thread:"one"})');
    expect(summary.text).toContain('xc_read({scope:"inbox", thread:"two"})');
    expect(summary.text).not.toContain('thread:"one、two"');
    expect(summary.text.split('\n').filter((line) => line.startsWith('xc_read('))).toHaveLength(2);
  });

  it('F4 low-priority fallback never evicts a rendered high-priority row', () => {
    const messages = [
      ...Array.from({ length: 9 }, (_, i) => msg({ id: `high-${i}`, urgent: true, taskId: 't1', content: `HIGH-${i}` })),
      ...Array.from({ length: 3 }, (_, i) => msg({ id: `chat-${i}`, taskId: 't1', content: `CHAT-${i}` })),
    ];
    const summary = renderMailSummary({ messages, team });
    const highLines = summary.text.split('\n').filter((line) => line.startsWith('[须处理]'));
    expect(highLines).toHaveLength(9);
    for (let i = 0; i < 9; i += 1) expect(highLines[i]).toContain(`HIGH-${i}`);
  });

  it('D1 large mixed task keeps high-priority rows and reserves the chat fallback count', () => {
    const statuses = ['failed', 'blocked', 'in_progress', 'completed', 'failed', 'blocked', 'in_progress', 'completed'];
    const messages = [
      ...statuses.map((status, i) => receipt(status, { id: `receipt-${i}`, taskId: 't1', sourceTaskId: 't1' })),
      ...Array.from({ length: 30 }, (_, i) => msg({ id: `chat-${i}`, taskId: 't1', content: `CHAT-${i}` })),
    ];
    const summary = renderMailSummary({ messages, team });
    const contentLines = summary.text.split('\n')
      .filter((line) => line.startsWith('▸') || line.startsWith('[须处理]') || line.startsWith('其余'));
    expect(contentLines).toHaveLength(10);
    expect(contentLines.filter((line) => line.startsWith('[须处理]'))).toHaveLength(8);
    expect(contentLines.at(-1)).toContain('其余 30 条普通消息');
    expect(summary.text).not.toContain('CHAT-29');
    expect(summary.text.length).toBeLessThanOrEqual(2500);
    for (const line of contentLines) expect(line.length).toBeLessThanOrEqual(160);
  });

  it('F8 replyTo root accepts exactly 32 hops', () => {
    const chain = Array.from({ length: 34 }, (_, i) => msg({ id: `d${i}`, ...(i > 0 ? { replyTo: `d${i - 1}` } : {}) }));
    expect(threadKeyOf(chain[32]!, chain)).toBe('d0');
    expect(threadKeyOf(chain[33]!, chain)).toBe('d33');
  });

  it('F9 engine messages are labeled as system with no session', () => {
    const summary = renderMailSummary({ messages: [msg({ id: 'engine-alert', from: 'engine', content: '告警' })], team });
    expect(summary.text).toContain('系统（无会话）: 告警');
    expect(summary.text).toContain('来源会话（可用宿主的 ReadSession 读来源对话）：系统（无会话）');
    expect(summary.text).not.toContain('engine（会话不可用）');
  });

  it('F12 summary and reply excerpts use only the first line', () => {
    const parent = msg({ id: 'multi', content: '首行\nSECRET-SECOND-LINE' });
    const child = msg({ id: 'child', content: '回复', replyTo: parent.id });
    const assignment = msg({ id: 'assignment', content: JSON.stringify({
      type: 'task-assignment', taskId: 't2', prompt: '任务首行\nSECRET-ASSIGNMENT-LINE',
    }) });
    const summary = renderMailSummary({ messages: [parent, child, assignment], history: [parent, child] });
    expect(summary.text).toContain('首行');
    expect(summary.text).toContain('回复 alice的首行');
    expect(summary.text).toContain('任务首行');
    expect(summary.text).not.toContain('SECRET-SECOND-LINE');
    expect(summary.text).not.toContain('SECRET-ASSIGNMENT-LINE');
  });
});
