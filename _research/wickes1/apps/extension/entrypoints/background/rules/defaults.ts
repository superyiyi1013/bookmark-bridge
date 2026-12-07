/**
 * 出厂默认体系与种子规则。
 *
 * 设计立场（见 DESIGN.md §5）：出厂必须能用，不能把"设计分类"这件事丢给用户。
 * 但规则只出且仅出**无争议**的那几条——代码托管平台就那三个，不会错。
 * 边界模糊的（B 站既能看教程也能娱乐）留给 agent 按用户实际习惯生成。
 */
import type { Rule, RulesConfig } from './engine.js';

export interface TaxonomyNode {
  path: string;
  desc: string;
}

export interface Taxonomy {
  id: string;
  name: string;
  version: number;
  axis: 'scenario' | 'domain' | 'hybrid';
  nodes: TaxonomyNode[];
  /** 顶层分类名，用于判断"是否已经在体系内" */
  topLevels: string[];
}

export const DEFAULT_TAXONOMY: Taxonomy = {
  id: 'default-v1',
  name: '通用体系',
  version: 1,
  axis: 'scenario',
  nodes: [
    { path: '学习', desc: '课程、教材、语言教程、题库、考试资料' },
    { path: '开发', desc: '代码仓库、框架文档、语言参考、技术博客' },
    { path: 'AI 工具', desc: '大模型产品、API 控制台、编程助手、提示词资源' },
    { path: '硬件与电子', desc: '芯片、EDA、元器件商城、开发板、飞控' },
    { path: '设计与创作', desc: '设计素材、3D 建模、PPT、图片视频处理' },
    { path: '娱乐', desc: '影视、动漫、音乐、游戏、模拟器' },
    { path: '阅读', desc: '文章、博客、资讯、小说' },
    { path: '效率工具', desc: '在线转换、网盘、笔记、文档协作' },
    { path: '生活', desc: '购物、健康、金融、出行、政务' },
    { path: '其他', desc: '暂时无法归类的兜底位，占比超过 15% 说明体系需要调整' },
  ],
  topLevels: ['学习', '开发', 'AI 工具', '硬件与电子', '设计与创作', '娱乐', '阅读', '效率工具', '生活', '其他'],
};

/**
 * 种子规则：只覆盖零争议的映射。
 * id 带 "seed:" 前缀，便于 agent 或用户识别并删除。
 */
export const DEFAULT_RULES: RulesConfig = {
  version: 1,
  rules: [
    {
      id: 'seed:code-hosting',
      when: { domain: ['github.com', 'gitee.com', 'gitlab.com', 'bitbucket.org'] },
      then: { path: '开发/代码托管' },
    },
  ] satisfies Rule[],
};

/** 首次运行时写入存储的初始设置 */
export interface RulesSettings {
  /** 是否对新收藏自动归类 */
  autoFileEnabled: boolean;
  /** 未命中规则的书签是否记入 inbox */
  inboxEnabled: boolean;
}

export const DEFAULT_SETTINGS: RulesSettings = {
  autoFileEnabled: true,
  inboxEnabled: true,
};