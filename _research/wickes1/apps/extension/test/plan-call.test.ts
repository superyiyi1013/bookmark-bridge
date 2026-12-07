/**
 * 计划调用桥（侧边栏 ↔ 宿主）测试。
 *
 * 这是侧边栏「一键整理 / 还原」唯一的出口，所以要证明：
 *   ① 请求真发出去了，且带对了 toolName / args
 *   ② 回包能按 requestId 对上，不串号
 *   ③ 没连接时立即失败，而不是无限等待
 *   ④ 超时会兜底，不把 UI 挂死
 */
import { describe, expect, test } from 'bun:test';
import { NativeMessageType } from '@chromium-bookmarks-mcp/shared';
import type { NativeMessage } from '@chromium-bookmarks-mcp/shared';
import { PlanCallBridge } from '../entrypoints/background/plan-call.js';

function collect() {
  const sent: NativeMessage[] = [];
  return {
    sent,
    send: (msg: NativeMessage) => {
      sent.push(msg);
      return true;
    },
  };
}

describe('PlanCallBridge', () => {
  test('发出的消息带对 toolName 与 args', async () => {
    const { sent, send } = collect();
    const bridge = new PlanCallBridge(send);
    const p = bridge.call('bookmark_plan_list', { limit: 5 });

    expect(sent).toHaveLength(1);
    expect(sent[0]!.type).toBe(NativeMessageType.PLAN_TOOL);
    expect(sent[0]!.payload).toEqual({ toolName: 'bookmark_plan_list', args: { limit: 5 } });

    bridge.handleResult({
      type: NativeMessageType.PLAN_TOOL_RESULT,
      requestId: 'host-side',
      responseToRequestId: sent[0]!.requestId,
      payload: { content: [{ type: 'text', text: '[]' }] },
    } satisfies NativeMessage);

    const res = await p;
    expect(res.isError).toBeFalsy();
    expect(res.content[0]!.text).toBe('[]');
  });

  test('回包按 requestId 对号，不串到另一个请求', async () => {
    const { sent, send } = collect();
    const bridge = new PlanCallBridge(send);
    const first = bridge.call('bookmark_plan', { ops: [] });
    const second = bridge.call('bookmark_plan_list');
    expect(bridge.size).toBe(2);

    bridge.handleResult({
      type: NativeMessageType.PLAN_TOOL_RESULT,
      requestId: 'h2',
      responseToRequestId: sent[1]!.requestId,
      payload: { content: [{ type: 'text', text: 'second' }] },
    });
    expect((await second).content[0]!.text).toBe('second');
    expect(bridge.size).toBe(1);

    bridge.handleResult({
      type: NativeMessageType.PLAN_TOOL_RESULT,
      requestId: 'h1',
      responseToRequestId: sent[0]!.requestId,
      payload: { content: [{ type: 'text', text: 'first' }] },
    });
    expect((await first).content[0]!.text).toBe('first');
  });

  test('未连接时立即失败', async () => {
    const bridge = new PlanCallBridge(() => false);
    const res = await bridge.call('bookmark_plan_list');
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('未连接');
  });

  test('超时兜底', async () => {
    const bridge = new PlanCallBridge(() => true, 10);
    const res = await bridge.call('bookmark_plan_apply', { plan_id: 'p_x' });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('超时');
    expect(bridge.size).toBe(0);
  });

  test('failAll 清掉所有等待中的 UI 请求', async () => {
    const bridge = new PlanCallBridge(() => true);
    const a = bridge.call('bookmark_plan_list');
    const b = bridge.call('bookmark_plan_list');
    bridge.failAll('连接已断开');
    expect((await a).content[0]!.text).toBe('连接已断开');
    expect((await b).content[0]!.text).toBe('连接已断开');
    expect(bridge.size).toBe(0);
  });

  test('无关回包返回 false 且不影响等待', async () => {
    const bridge = new PlanCallBridge(() => true);
    const p = bridge.call('bookmark_plan_list');
    expect(
      bridge.handleResult({
        type: NativeMessageType.PLAN_TOOL_RESULT,
        requestId: 'x',
        responseToRequestId: 'nope',
        payload: { content: [] },
      }),
    ).toBe(false);
    expect(bridge.size).toBe(1);
    bridge.failAll('done');
    await p;
  });
});