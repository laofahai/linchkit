import { z } from "zod";

export interface BuildReceipt {
  revision: string;
  run: string;
  url: string;
}

export interface BuildSource {
  successfulRun(id: string): Promise<BuildReceipt | null>;
}

export const gitRevision = /^[a-f0-9]{40}$/;
export const runIdentifier = /^[1-9][0-9]{0,15}$/;

const workflowRun = z.object({
  id: z.number().int(),
  workflow_id: z.number().int(),
  head_sha: z.string().regex(gitRevision),
  status: z.string(),
  conclusion: z.string().nullable(),
  event: z.string(),
  repository: z.object({ full_name: z.string() }),
  head_repository: z.object({ full_name: z.string() }).nullable(),
});

export function githubBuildSource(options: {
  repository: string;
  workflowId: string;
  token?: string;
  fetch?: typeof fetch;
}): BuildSource {
  if (!/^[\w.-]+\/[\w.-]+$/.test(options.repository) || !runIdentifier.test(options.workflowId)) {
    throw new Error("Invalid GitHub release source");
  }
  const request = options.fetch ?? fetch;
  const repo = options.repository.toLowerCase();
  return {
    async successfulRun(id) {
      if (!runIdentifier.test(id)) return null;
      const response = await request(`https://api.github.com/repos/${repo}/actions/runs/${id}`, {
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
        },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error("GitHub build source unavailable");
      const run = workflowRun.parse(await response.json());
      if (
        String(run.id) !== id ||
        String(run.workflow_id) !== options.workflowId ||
        run.event !== "push" ||
        run.status !== "completed" ||
        run.conclusion !== "success" ||
        run.repository.full_name.toLowerCase() !== repo ||
        run.head_repository?.full_name.toLowerCase() !== repo
      )
        return null;
      return {
        revision: run.head_sha,
        run: id,
        url: `https://github.com/${repo}/actions/runs/${id}`,
      };
    },
  };
}
