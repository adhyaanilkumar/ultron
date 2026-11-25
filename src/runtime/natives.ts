// Native method registry (spec 4 "Native methods"): TypeScript implementations registered by class and method
// name, with contracts like any method (Ajv on the args before the call and on the result after it).
import type { ClassIR } from "../compiler/index.js";
import { errorsText, isValid } from "./ajv.js";
import { hasNonFinite, ObjectError, type ObjectRef } from "./objects.js";

/**
 * Where a native call happens (T13, T25, decision 37): the `parallel for` iteration path, outermost first. The
 * interpreter always passes one (`[]` outside loops); a direct 4-arg `invoke` passes none, and natives read a
 * missing path as `[]` (T13 helper proofs pin that the impl then sees no iteration).
 */
export interface NativeContext {
  iteration?: number[];
}

/** T13's name for the same context. */
export type NativeCallContext = NativeContext;

export type NativeImpl = (
  self: ObjectRef,
  args: Record<string, unknown>,
  ctx: NativeContext,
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
    ctx: NativeContext = {},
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
    const result = await impl(self, args, Array.isArray(ctx?.iteration) ? { iteration: [...ctx.iteration] } : {});
    if (hasNonFinite(result) || !isValid(m.output, result)) {
      throw new ObjectError(
        "contract-violation",
        `${m.definedIn}.${method} returned a value that breaks its contract: ${errorsText(m.output)}.`,
      );
    }
    return result;
  }
}
