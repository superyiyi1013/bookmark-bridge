/**
 * 计划工具的非 MCP 分发器。
 *
 * 为什么需要它：侧边栏是扩展里的 UI，它没有 MCP 客户端，却必须能建计划、
 * 应用计划、撤销——**而不能自己写书签**（规矩 1：写入只走计划，撤销栈只有
 * 一份）。所以侧边栏把请求交给宿主，宿主用这里的分发器直接调计划工具。
 *
 * 实现方式：把 `registerPlanTools` 注册进一个极小的「假 server」收集句柄，
 * 之后按名字调用。刻意不重写工具逻辑——工具面是唯一真源，任何复制都会漂。
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerPlanTools } from './tools.js';
import type { CallTool } from './exec.js';

export type PlanToolContent = { type: 'text'; text: string };

export interface PlanToolResult {
  content: PlanToolContent[];
  isError?: boolean;
}

export interface PlanDispatcher {
  /** 已注册的计划工具名（用于自检与错误提示） */
  readonly names: string[];
  dispatch(name: string, args: Record<string, unknown>): Promise<PlanToolResult>;
}

type AnyHandler = (args: Record<string, unknown>, extra?: unknown) => Promise<unknown>;

export function createPlanDispatcher(call: CallTool): PlanDispatcher {
  const handlers = new Map<string, AnyHandler>();

  // 只实现 registerTool 一个方法：计划工具的注册只用得到它。
  const fakeServer = {
    registerTool(name: string, _config: unknown, handler: AnyHandler) {
      handlers.set(name, handler);
    },
  } as unknown as McpServer;

  registerPlanTools(fakeServer, call);

  return {
    names: [...handlers.keys()],
    async dispatch(name, args) {
      const handler = handlers.get(name);
      if (!handler) {
        return {
          content: [{ type: 'text', text: `Unknown plan tool: ${name}` }],
          isError: true,
        };
      }
      try {
        const result = (await handler(args, {})) as PlanToolResult;
        return result;
      } catch (err) {
        return {
          content: [{ type: 'text', text: (err as Error).message }],
          isError: true,
        };
      }
    },
  };
}