export { Config } from './config.js'
export {
  loadStrideRuntime,
  StrideRuntimeClient,
  type BatchEditOp,
  type BatchEditResponse,
  type BatchReadRequest,
  type BatchReadResponse,
  type CompactResult,
  type ContextPackResult,
  type DedupDecision,
  type FileOutline,
  type IndexedFile,
  type RawStrideRuntime,
  type RefReadResult,
  type RoutePlan,
  type SessionSummary,
  type SymbolBody,
  type SymbolEntry,
  type SymbolReadResult,
  type ToolDescriptor,
  type ToolRankEntry,
} from './native.js'
export { apply, applyWithRuntime, inject, name, type ApplyOptions } from './plugin.js'
