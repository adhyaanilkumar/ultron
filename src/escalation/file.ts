import { writeEscalationDoc } from "./doc.js";
import type { EscalationInput, EscalationResult, Escalator } from "./types.js";

/** Offline escalator: only writes the `Escalation` doc. */
export class FileEscalator implements Escalator {
  escalate(input: EscalationInput): Promise<EscalationResult> {
    return writeEscalationDoc(input);
  }
}
