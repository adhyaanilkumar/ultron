// T11 FakeDriver fixtures for hello.vis and reviewers.vis (not a test file). Proven in helpers-proof.test.ts.
// Written by the independent tester. Developers never edit this file.
import type { FakeStep } from "../../../src/session/index.js";

export const SUMMARY = { title: "A short doc", bullets: ["one", "two"], tone: "plain" };

export const HELLO_FIXTURES: Record<string, FakeStep[][]> = {
  "Summarizer.init": [[]],
  "Summarizer.summarize": [[{ structured: SUMMARY }]],
};

export const DECISION = { verdict: "approve", comment: "style ok" };

/** reviewers.vis fixtures; `verdict` is what CriticGate.approve returns. `critic` names the bound class. */
export function REVIEW_FIXTURES(verdict: string, critic = "StyleCritic"): Record<string, FakeStep[][]> {
  return {
    [`${critic}.init`]: [[]],
    [`${critic}.review`]: [
      [
        { tool: "Write", input: { file_path: "protected/findings.md", content: "# Findings\n\n- fine\n" } },
        { structured: DECISION },
      ],
    ],
    "CriticGate.approve": [[{ structured: { verdict, comment: verdict === "approve" ? "ready" : "not ready yet" } }]],
  };
}
