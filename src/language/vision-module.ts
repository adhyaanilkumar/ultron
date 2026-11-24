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
import { VisionGeneratedModule, VisionGeneratedSharedModule } from "./generated/module.js";
import { VisionValueConverter } from "./value-converter.js";

/** Vision's overrides of Langium's core services (no language server in V0). */
export const VisionModule: Module<LangiumCoreServices, PartialLangiumCoreServices> = {
  parser: {
    ValueConverter: () => new VisionValueConverter(),
  },
};

export interface VisionServices {
  shared: LangiumSharedCoreServices;
  Vision: LangiumCoreServices;
}

/** Core (parser-only) Langium services for Vision. File reading is done by the caller. */
export function createVisionServices(): VisionServices {
  const shared = inject(createDefaultSharedCoreModule(EmptyFileSystem), VisionGeneratedSharedModule);
  const Vision = inject(createDefaultCoreModule({ shared }), VisionGeneratedModule, VisionModule);
  shared.ServiceRegistry.register(Vision);
  return { shared, Vision };
}
