/**
 * @vessel-agent/core/session 模块
 * @module @vessel-agent/core/session
 */

export type { ProjectionCachePort, ProjectionCacheSnapshot } from '../types/projection-cache.js';
export { PROJECTION_CACHE_VERSION } from '../types/projection-cache.js';
export type {
  RunRecord,
  RunRecordStore,
  RunResumeCode,
  RunStatus,
  RunUsage,
} from '../types/run-record-store.js';
export { RunAlreadyRunningError, RunResumeError } from '../types/run-record-store.js';
export type {
  LegacyRunSnapshot,
  ResumeAfterRestart,
  ResumeMarkerRegistry,
  SessionInfo,
  SessionState,
  SessionStatus,
  SessionStore,
} from '../types/session.js';
export {
  ATOMIC_WRITE_TMP_NAME_RE,
  AtomicWriteError,
  type AtomicWriteOptions,
  atomicWrite,
  ORPHAN_TMP_MAX_AGE_MS,
  ORPHAN_TMP_MAX_DELETIONS,
  ORPHAN_TMP_TIME_BUDGET_MS,
  type OrphanTmpSweepOptions,
  type OrphanTmpSweepResult,
  sweepOrphanAtomicWriteTmps,
} from './atomic-write.js';
export {
  type DeriveCompactionIndexInput,
  type DeriveCompactionIndexResult,
  deriveCompactionIndex,
} from './compaction-index-derive.js';
export {
  appendCompactionIndex,
  COMPACTION_INDEX_FILE,
  COMPACTION_INDEX_MAX_BYTES,
  compactionIndexPath,
  readCompactionIndex,
} from './compaction-index-store.js';
export {
  RECALL_MAX_SCANNED_EVENTS,
  RECALL_PAGE_EVENTS,
  type RecallCompactedInput,
  type RecallCompactedResult,
  type RecallDegraded,
  type RecalledMessage,
  type RecallRange,
  type RecallStopReason,
  recallCompactedMessages,
} from './compaction-recall.js';
export {
  type DeleteSessionDataOptions,
  type DeleteSessionDataResult,
  deleteSessionData,
  SessionDeleteConflictError,
  type SessionLogDirectoryPort,
} from './delete-session.js';
export { FileSessionStore, forEachBounded, SessionCorruptError } from './file-backend.js';
export {
  askAnswerMessageIdOf,
  assignMessageIdentities,
  assistantMessageIdOf,
  dropDuplicateMessageIds,
  injectedHookMessageIdOf,
  injectedMessageIdOf,
  noticeMessageIdOf,
  seedMessageIdOf,
  userMessageIdOf,
  withMessageId,
  withRunIdentity,
} from './message-identity.js';
export {
  alignMessageSeqs,
  createProjectionCursor,
  extendProjection,
  mergeHistoryProjection,
  PROJECTION_CURSOR_MAX_TOOL_CALLS,
  type ProjectableEvent,
  type ProjectionCursor,
  type ProjectMessagesOptions,
  projectedKeepCount,
  projectMessages,
  reconcileCachedProjection,
} from './project-messages.js';
export {
  cursorFromProjectionSnapshot,
  FileProjectionCache,
  PROJECTION_CACHE_MAX_BYTES,
  PROJECTION_CACHE_SUFFIX,
  serializeProjectionCursor,
} from './projection-cache.js';
export {
  type PruneRunsOptions,
  type PruneRunsResult,
  pruneRuns,
} from './prune.js';
export { FileRunRecordStore, MemoryRunRecordStore } from './run-record-store.js';
export type { SessionLogIndex } from './session-index.js';
export { removeLegacySessionTrace, sessionLogDirExists } from './session-log-dir.js';
export {
  compareSessionInfo,
  deriveLastMessage,
  deriveSessionMeta,
  isPlaceholderTitle,
  MemorySessionStore,
  normalizeResumeAfterRestart,
  toSessionInfo,
  withTitleSource,
} from './session-store.js';
export { SQLiteSessionStore } from './sqlite-backend.js';
