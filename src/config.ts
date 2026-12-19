import Schema from '@deepseek-ai/schemastery'

export interface Config {
  enableTelemetry: boolean
  enableCompaction: boolean
  enableReadDedup: boolean
  enableZeroTurnRouting: boolean
  enableCodeTools: boolean
  shellMaxBytes: number
  jsonMaxBytes: number
}

export const Config: Schema<Config> = Schema.object({
  enableTelemetry: Schema.boolean().default(true).description('Track per-session token, cache hit ratio and tool latency metrics.'),
  enableCompaction: Schema.boolean().default(true).description('Compact noisy shell logs and large JSON MCP payloads with lossless overflow references.'),
  enableReadDedup: Schema.boolean().default(true).description('Deduplicate repeated file reads and emit incremental diffs for small edits.'),
  enableZeroTurnRouting: Schema.boolean().default(true).description('Pre-mount intent-matched tools in-turn and index long-tail tools for direct dispatch.'),
  enableCodeTools: Schema.boolean().default(true).description('Register in-process Rust N-API outline, symbol read, and context-pack tools.'),
  shellMaxBytes: Schema.natural().min(512).max(65536).default(4096).description('Byte budget before compacting shell tool outputs.'),
  jsonMaxBytes: Schema.natural().min(512).max(65536).default(4096).description('Byte budget before summarizing JSON MCP outputs.'),
})
