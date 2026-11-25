export { cmdLine, killTree, LOG_TAIL_BYTES, resolveExecutable, runCommand, splitCommand } from "./exec.js";
export { type NativeImpl, NativeRegistry } from "./natives.js";
export {
  ACCESS_DIRS,
  chooseConstructor,
  classHash,
  classNameProblem,
  hasNonFinite,
  idProblem,
  MAX_ID_LENGTH,
  type NewObjectOptions,
  newObject,
  ObjectError,
  type ObjectErrorCode,
  type ObjectRef,
} from "./objects.js";
