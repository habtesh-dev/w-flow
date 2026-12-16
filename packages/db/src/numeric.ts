// Canonical numeric implementation lives in packages/core/src/numeric.ts
// Re-exported here to preserve acyclic dependency direction (packages/core <- packages/db)
// and 100% backwards compatibility for packages/db consumers.
export * from '../../core/src/numeric.js';
