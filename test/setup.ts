import { setDefaultTimeout } from "bun:test";

// Bun's own default of five seconds is too short for tests that start processes on a busy machine
// (macOS checks every new executable first). A test that times out inside spawnSync is worse than
// slow: Bun 1.3.14 can then spin forever in a later test's spawnSync, with no output.
setDefaultTimeout(60_000);
