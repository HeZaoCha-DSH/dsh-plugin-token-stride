export { Config } from './config.js'
export {
  loadStrideRuntime,
  StrideRuntimeClient,
  type CompactResult,
  type DedupDecision,
  type RawStrideRuntime,
  type RefReadResult,
  type SessionSummary,
  type ToolRankEntry,
} from './native.js'
export { apply, applyWithRuntime, inject, name, type ApplyOptions } from './plugin.js'
