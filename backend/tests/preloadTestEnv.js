// Runs before setupTestDb.js / application modules so offline test suites use deterministic
// local media fixtures unless TEST_VIDEO_SOURCE_PROVIDER explicitly overrides it.
process.env.VIDEO_SOURCE_PROVIDER =
  process.env.TEST_VIDEO_SOURCE_PROVIDER || 'local';
