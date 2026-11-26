import {
  createDefaultCoreModule,
  createDefaultSharedCoreModule,
  EmptyFileSystem,
  inject,
  type LangiumCoreServices,
  type LangiumSharedCoreServices,
  type Module,
  type PartialLangiumCoreServices,
} from "langium";
import { UltronGeneratedModule, UltronGeneratedSharedModule } from "./generated/module.js";
import { UltronValueConverter } from "./value-converter.js";

/** Ultron's overrides of Langium's core services (no language server in V0). */
export const UltronModule: Module<LangiumCoreServices, PartialLangiumCoreServices> = {
  parser: {
    ValueConverter: () => new UltronValueConverter(),
  },
};

export interface UltronServices {
  shared: LangiumSharedCoreServices;
  Ultron: LangiumCoreServices;
}

/** Core (parser-only) Langium services for Ultron. File reading is done by the caller. */
export function createUltronServices(): UltronServices {
  const shared = inject(createDefaultSharedCoreModule(EmptyFileSystem), UltronGeneratedSharedModule);
  const Ultron = inject(createDefaultCoreModule({ shared }), UltronGeneratedModule, UltronModule);
  shared.ServiceRegistry.register(Ultron);
  return { shared, Ultron };
}
