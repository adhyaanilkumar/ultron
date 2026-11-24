export { FakeDriver, type FakeDriverOptions, type FakeStep } from "./fake-driver.js";
export {
  GuardConfigError,
  type HookDecision,
  matcherApplies,
  prepareFailClosedHooks,
  runPreToolUse,
} from "./hooks.js";
export {
  type AssertPlanAuthOptions,
  assertPlanAuth,
  PlanAuthError,
  type PlanGuardOptions,
  withPlanGuard,
} from "./plan-guard.js";
export { mapResult, type QueryFn, SdkDriver, type SdkDriverOptions } from "./sdk-driver.js";
export {
  type AgentDriver,
  type DriverEvent,
  type ErrorSubtype,
  type HookCallbackLike,
  type HookCallbackMatcherLike,
  type PreToolUseInput,
  RESULT_SUBTYPES,
  type ResultSubtype,
  type SessionCall,
  type SessionRequest,
  type SessionResult,
  type SessionRunner,
} from "./types.js";
