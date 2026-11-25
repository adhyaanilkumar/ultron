// Native method registry (spec 4 "Native methods"): TypeScript implementations registered by class and method
// name, with contracts like any method (Ajv on the args before the call and on the result after it).
import type { ClassIR } from "../compiler/index.js";
import { errorsText, isValid } from "./ajv.js";
import { hasNonFinite, ObjectError, type ObjectRef } from "./objects.js";

/** What a native call knows about where it runs (T13, decision 37): its `parallel for` iteration path. */
export interface NativeCallContext {
  /** [i] inside a parallel for, [i, j] nested; absent outside any loop. */
  iteration?: number[];
}

export type NativeImpl = (
  self: ObjectRef,
  args: Record<string, unknown>,
  ctx?: NativeCallContext,
) => unknown | Promise<unknown>;

export class NativeRegistry {
  private readonly impls = new Map<string, Map<string, NativeImpl>>();

  register(className: string, method: string, impl: NativeImpl): void {
    let byMethod = this.impls.get(className);
    if (!byMethod) {
      byMethod = new Map();
      this.impls.set(className, byMethod);
    }
    if (byMethod.has(method)) {
      throw new ObjectError("duplicate-native", `A native ${className}.${method} is already registered.`);
    }
    byMethod.set(method, impl);
  }

  get(className: string, method: string): NativeImpl | undefined {
    return this.impls.get(className)?.get(method);
  }

  async invoke(
    classIr: ClassIR,
    self: ObjectRef,
    method: string,
    args: Record<string, unknown>,
    ctx: NativeCallContext = {},
  ): Promise<unknown> {
    const m = Object.hasOwn(classIr.methods, method) ? classIr.methods[method] : undefined;
    if (m?.native !== true) {
      throw new ObjectError("not-native", `${classIr.name}.${method} is not a native method.`);
    }
    const impl = this.get(m.definedIn, method);
    if (!impl) throw new ObjectError("missing-native", `No implementation is registered for ${m.definedIn}.${method}.`);
    const plain =
      args !== null &&
      typeof args === "object" &&
      !Array.isArray(args) &&
      [Object.prototype, null].includes(Object.getPrototypeOf(args));
    if (!plain || hasNonFinite(args) || !isValid(m.input, args)) {
      const why = !plain
        ? "the args are not a plain object"
        : hasNonFinite(args)
          ? "the args hold NaN or an infinite number"
          : errorsText(m.input);
      throw new ObjectError("bad-args", `Bad args for ${classIr.name}.${method}: ${why}.`);
    }
    const result = await impl(self, args, ctx);
    if (hasNonFinite(result) || !isValid(m.output, result)) {
      throw new ObjectError(
        "contract-violation",
        `${m.definedIn}.${method} returned a value that breaks its contract: ${errorsText(m.output)}.`,
      );
    }
    return result;
  }
}
