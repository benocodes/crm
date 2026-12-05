// Test-only ([[CORE900]]): what the Worker's suites need to drive an erasure through the job stage: the engine's kit with its custom objects and
// extension fields, the heaviest person it has, the engine's two phases (which the package does not export) and the queued record.
export { runErasure, runErasureObjects } from '../erasures/engine.js'
export { fileBlobKey } from '../messaging/r2-keys.js'
export { EXTEND, openErasureKit, type ErasureKit } from './erasure-kit.js'
export { TABLES, dumpAll, heavyPerson, queueErasure, seedHeavyPerson, PAT } from './erasure-engine-kit.js'
