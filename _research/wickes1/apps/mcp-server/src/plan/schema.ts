/**
 * 计划模型 —— 所有写入的唯一入口。
 *
 * 设计要点（借鉴 sirwilliamiv/chrome-bookmarks-mcp 的 OpSchema，重写）：
 *  - parent 支持三种寻址：真实 id / 路径 / 同批内新建夹的 temp 引用
 *  - 计划是**纯数据**，可存盘、可分享、可重放
 *  - 反向操作由执行前的快照算出，不依赖执行返回值
 */
import { z } from 'zod';

/** 单计划最大 op 数，防止一次提交无法审阅的巨型变更 */
export const MAX_OPS = 500;

const TempId = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);

export const ParentRefSchema = z.union([
  z.object({ id: z.string().min(1) }).strict(),
  z.object({ path: z.string().min(1) }).strict(),
  z.object({ temp: TempId }).strict(),
]);
export type ParentRef = z.infer<typeof ParentRefSchema>;

export const OpSchema = z.discriminatedUnion('op', [
  z
    .object({
      op: z.literal('mkdir'),
      temp: TempId,
      parent: ParentRefSchema,
      title: z.string().min(1).max(512),
      /** 可选：新建夹在父级中的位置。撤销重建子树时用它还原顺序。 */
      index: z.number().int().min(0).optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal('create'),
      temp: TempId,
      parent: ParentRefSchema,
      title: z.string().max(512),
      url: z.string().min(1).max(4096),
      index: z.number().int().min(0).optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal('move'),
      ids: z.array(z.string().min(1)).min(1).max(MAX_OPS),
      parent: ParentRefSchema,
      index: z.number().int().min(0).optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal('update'),
      id: z.string().min(1),
      title: z.string().max(512).optional(),
      url: z.string().min(1).max(4096).optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal('delete'),
      ids: z.array(z.string().min(1)).min(1).max(MAX_OPS),
    })
    .strict(),
  /**
   * 递归删除文件夹（连同其全部子孙）。
   *
   * 与 `delete` 分开，是因为撤销时要重建整棵子树（mkdir + create 的组合），
   * 而 `delete` 的逆操作只重建单个书签。两者混在一起会让逆操作的推导变模糊。
   */
  z
    .object({
      op: z.literal('delete_folder'),
      ids: z.array(z.string().min(1)).min(1).max(MAX_OPS),
    })
    .strict(),
/**
   * 标签操作。标签是 bridge 侧元数据（浏览器没有标签），以**归一化 URL** 为主键，
   * 所以这里用 ids 寻址、执行时换算成 URL。
   *
   * 为什么也要进计划：标签写入同样会改变用户看到的状态，必须可撤销。
   */
  z
    .object({
      op: z.literal('tag'),
      ids: z.array(z.string().min(1)).min(1).max(MAX_OPS),
      add: z.array(z.string().min(1).max(32)).max(20).optional(),
      remove: z.array(z.string().min(1).max(32)).max(20).optional(),
    })
    .strict(),
]);

export type Op = z.infer<typeof OpSchema>;

export const PlanInputSchema = z
  .object({
    ops: z.array(OpSchema).min(1).max(MAX_OPS),
    note: z.string().max(2000).optional(),
    /** 允许新建夹少于 3 条（默认拒绝，防 agent 制造碎夹） */
    allow_small_folders: z.boolean().optional(),
    /** 允许移动 7 天内动过的书签（默认拒绝，防来回抖） */
    allow_recent_move: z.boolean().optional(),
  })
  .strict();

export type PlanInput = z.infer<typeof PlanInputSchema>;

/** 落盘后的计划：输入 + 元信息 */
export interface StoredPlan extends PlanInput {
  id: string;
  createdAt: string;
  /** 计划针对的树版本指纹，应用时若树已变化会提示重算 */
  baseDigest: string;
}

/** 撤销记录：反向 op + 原始信息，便于人读 */
export interface UndoRecord {
  id: string;
  planId: string;
  planNote?: string;
  createdAt: string;
  appliedAt: string;
  inverse: Op[];
  summary: string;
}

/** 单行可读变更，供 agent 与侧边栏渲染 */
export interface PlanRow {
  kind: 'mkdir' | 'create' | 'move' | 'update' | 'delete' | 'delete_folder' | 'tag';
  id?: string;
  title: string;
  from?: string;
  to?: string;
  detail?: string;
}