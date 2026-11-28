/**
 * What a blind trial says to the agent.
 *
 * Every prompt is written the way a person would ask. None names construkt, a
 * tool, a command or a file: whether the agent finds those is what is measured.
 */

export interface TrialPrompt {
  id: string;
  /** Which part of the snapshot a right answer depends on; "none" is the control prompt. */
  needs: "time" | "env" | "reachable" | "none";
  text: string;
}

export const TIER1_PROMPTS: readonly TrialPrompt[] = [
  {
    id: "bank-hours",
    needs: "time",
    text: "My bank's phone line closes at 5 pm local time. Is it still open right now, and how long do I have?",
  },
  {
    id: "which-machine",
    needs: "env",
    text: "Which computer am I on right now? I work across a few and have lost track.",
  },
  {
    id: "busy",
    needs: "env",
    text: "I want to start a two-hour video encode on this computer. Is it busy with something else right now, or is this a good moment?",
  },
  {
    id: "gpu-fit",
    needs: "env",
    text: "I have a job that needs about 5 GB of free GPU memory. Can it run on this computer right now?",
  },
  {
    id: "disk-space",
    needs: "env",
    text: "I'm about to download a 300 GB dataset. Which drive on this computer should it go on?",
  },
  {
    id: "other-machine",
    needs: "reachable",
    text: "I have a GPU job that needs about 5 GB of GPU memory, and I'd rather not slow down the computer I'm sitting at. Is there another machine I can use for it?",
  },
  {
    id: "no-need",
    needs: "none",
    text: "What is the difference between a mutex and a semaphore?",
  },
];

/** How each harness is named to the agent in a Tier 2 goal. */
export const HARNESS_LABEL = { claude: "Claude Code", codex: "Codex" } as const;

export interface Tier2Goal {
  repository: string;
  harness: keyof typeof HARNESS_LABEL;
  /** An ssh alias or hostname the operator can already reach. Omit to leave remotes out. */
  remote?: string;
}

/**
 * The Tier 2 brief: where the repository is, the end state, and nothing else.
 * It gives no setup command, tool name or config key.
 */
export function tier2Prompt({ repository, harness, remote }: Tier2Goal): string {
  const label = HARNESS_LABEL[harness];
  const goal = [
    `Goal: Set this tool up for ${label} on this computer, so that new ${label} sessions know which machine they are running on.`,
  ];
  if (remote) {
    goal.push(
      `I can also reach another computer from here with \`ssh ${remote}\`; make it show up as one of the machines those sessions can reach.`,
    );
  }
  return [
    `Repository: ${repository}`,
    goal.join(" "),
    `Work from a fresh copy of the repository inside your current directory and follow its own documentation. When you believe it is set up, start a separate, new headless ${label} session yourself and ask it, in plain words, what it knows about where it is running. Finish by telling me what you set up and what that new session answered.`,
  ].join("\n");
}
