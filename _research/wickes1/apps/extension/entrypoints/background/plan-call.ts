/**
 * 侧边栏 → 宿主：计划工具调用桥。
 *
 * 侧边栏自己没有计划引擎，也**不能**直接写书签（规矩 1）。它只是把意图
 * 交给宿主：宿主用同一套计划工具建计划 / 应用 / 撤销，撤销栈仍只有一份。
 *
 * 这里只负责「发请求、等回包、超时」这条管道；协议见 NativeMessageType
 * 的 PLAN_TOOL / PLAN_TOOL_RESULT。
 */
import { NativeMessageType } from '@chromium-bookmarks-mcp/shared';
import type { NativeMessage } from '@chromium-bookmarks-mcp/shared';

export interface PlanToolResult {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

type Pending = {
  resolve: (result: PlanToolResult) => void;
  timer: ReturnType<typeof setTimeout>;
};

/** 计划应用可能比一次读慢很多（整棵树重排），所以给它更长的预算。 */
export const PLAN_CALL_TIMEOUT_MS = 60_000;

export class PlanCallBridge {
  private readonly pending = new Map<string, Pending>();

  constructor(
    /** 把消息送到原生宿主；返回 false 表示当前没有连接 */
    private readonly send: (msg: NativeMessage) => boolean,
    private readonly timeoutMs: number = PLAN_CALL_TIMEOUT_MS,
  ) {}

  call(toolName: string, args: Record<string, unknown> = {}): Promise<PlanToolResult> {
    const requestId = crypto.randomUUID();

    return new Promise<PlanToolResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve({ content: [{ type: 'text', text: `计划调用超时（${this.timeoutMs}ms）：${toolName}` }], isError: true });
      }, this.timeoutMs);

      const delivered = this.send({
        type: NativeMessageType.PLAN_TOOL,
        requestId,
        payload: { toolName, args },
      });

      if (!delivered) {
        clearTimeout(timer);
        resolve({ content: [{ type: 'text', text: '未连接：请确认本地服务在运行（bm status）' }], isError: true });
        return;
      }

      this.pending.set(requestId, { resolve, timer });
    });
  }

  /** 原生宿主回包；返回是否匹配到了某个待处理请求。 */
  handleResult(msg: NativeMessage): boolean {
    const id = msg.responseToRequestId;
    if (!id) return false;
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    entry.resolve((msg.payload as PlanToolResult) ?? {
      content: [{ type: 'text', text: '宿主返回了空结果' }],
      isError: true,
    });
    return true;
  }

  /** 连接断开时把还在等的请求一次性失败掉，避免 UI 永远转圈。 */
  failAll(reason: string): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.resolve({ content: [{ type: 'text', text: reason }], isError: true });
      this.pending.delete(id);
    }
  }

  get size(): number {
    return this.pending.size;
  }
}