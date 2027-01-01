/**
 * 《余烬回廊》玩法核心统一出口。
 * 渲染层只需 `import { ... } from '../core'`（或 '../core/index'）。
 * 也导出全部公共类型与数据内容；本模块及全部依赖均不引用 Babylon / DOM / Node API。
 */
export * from './types';
export * from './rng';
export * from './geometry';
export * from './rooms';
export * from './run';
export * from './save';
export * from '../data/content';
