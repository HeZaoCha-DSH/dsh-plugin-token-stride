export { Config } from './config.js'
export {
  loadStrideRuntime,
  StrideRuntimeClient,
  type CompactResult,
  type ContextPackResult,
  type DedupDecision,
  type FileOutline,
  type IndexedFile,
  type RawStrideRuntime,
  type RefReadResult,
  type RoutePlan,
  type SearchHit,
  type SessionSummary,
  type SymbolBody,
  type SymbolEntry,
  type SymbolReadResult,
  type ToolDescriptor,
  type ToolRankEntry,
} from './native.js'
export { apply, applyWithRuntime, inject, name, type ApplyOptions } from './plugin.js'
