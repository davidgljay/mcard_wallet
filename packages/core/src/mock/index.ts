// Entry for `@mcard/core/mock`. Imports only from ../wallet-core and files in this folder; no runtime dependencies.
export { MockCore, MOCK_INVITE_CASES, MOCK_LOGIN_CASES, MOCK_SCENARIOS, isMockScenario } from "./MockCore";
export type { MockCoreOptions, MockFailures, MockInviteCase, MockLoginCase, MockScenario } from "./MockCore";
export { ManualClock, systemClock } from "./clock";
export type { MockClock } from "./clock";
export * as fixtures from "./fixtures";
