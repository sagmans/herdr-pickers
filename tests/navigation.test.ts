import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Herdr } from "../src/client/herdr.ts";
import { loadNavigationTargets } from "../src/navigation.ts";

const REPO_WORKTREES_PREFIX = "herdr-pickers-repo-worktrees-";
const REPO_WORKSPACES_PREFIX = "herdr-pickers-repo-workspaces-";
const TRACKED_REPOS_PREFIX = "herdr-pickers-tracked-repos-";
const SOURCE_PREFIX = "herdr-pickers-source-";
const SIGNAL = new AbortController().signal;

function herdrWith(handler: (args: readonly string[]) => string, commands: string[][] = []): Herdr {
  return new Herdr({
    runner: async (argv) => {
      const args = argv.slice(1);
      commands.push([...args]);
      return { stdout: handler(args), stderr: "", exitCode: 0 };
    },
  });
}

describe("navigation modes", () => {
  test("builds same-repository worktrees with open and unopened checkouts", async () => {
    const repo = mkdtempSync(join(tmpdir(), REPO_WORKTREES_PREFIX));
    const current = join(repo, "current");
    const main = join(repo, "main");
    const unopened = join(repo, "unopened");
    const herdr = herdrWith((args) =>
      args[0] === "workspace"
        ? JSON.stringify({
            result: {
              workspaces: [
                {
                  workspace_id: "current",
                  focused: true,
                  worktree: { repo_root: repo, checkout_path: current, is_linked_worktree: true },
                },
                { workspace_id: "main", worktree: { repo_root: repo, checkout_path: main, is_linked_worktree: true } },
              ],
            },
          })
        : JSON.stringify({
            result: {
              source: { repo_root: repo },
              worktrees: [
                { path: repo, is_bare: true },
                { path: current, branch: "feature/current", open_workspace_id: "current" },
                { path: main, branch: "main", open_workspace_id: "main" },
                { path: unopened, branch: "feature/unopened" },
              ],
            },
          }),
    );

    const targets = await loadNavigationTargets("repo-worktrees", {
      herdr,
      context: { workspaceId: "current" },
      projectRoots: [],
      signal: SIGNAL,
    });

    expect(
      targets.map((target) =>
        target.kind === "worktree" ? [target.branch, target.existingWorkspaceId, target.current] : [],
      ),
    ).toEqual([
      ["feature/current", "current", true],
      ["main", "main", false],
      ["feature/unopened", undefined, false],
    ]);
  });
});

describe("navigation workspace scoping and project lists", () => {
  test("scopes repository workspaces from source provenance and still loads fallback scope", async () => {
    const repo = mkdtempSync(join(tmpdir(), REPO_WORKSPACES_PREFIX));
    const current = join(repo, "current");
    const other = join(repo, "other");
    mkdirSync(join(repo, ".git"));
    mkdirSync(current);
    mkdirSync(other);
    const commands: string[][] = [];
    const herdr = herdrWith(
      (args) =>
        args[0] === "workspace"
          ? JSON.stringify({
              result: {
                workspaces: [
                  {
                    workspace_id: "current",
                    focused: true,
                    worktree: { repo_root: repo, checkout_path: current, is_linked_worktree: true },
                  },
                  {
                    workspace_id: "main",
                    worktree: { repo_root: repo, checkout_path: repo, is_linked_worktree: false },
                  },
                  {
                    workspace_id: "other",
                    worktree: { repo_root: repo, checkout_path: other, is_linked_worktree: true },
                  },
                  {
                    workspace_id: "elsewhere",
                    worktree: { repo_root: "/elsewhere", checkout_path: "/elsewhere/main", is_linked_worktree: true },
                  },
                ],
              },
            })
          : JSON.stringify({ result: { source: { repo_root: repo }, worktrees: [] } }),
      commands,
    );

    const targets = await loadNavigationTargets("repo-workspaces", {
      herdr,
      context: { workspaceId: "current" },
      projectRoots: [],
      signal: SIGNAL,
    });

    expect(targets.map((target) => (target.kind === "workspace" ? target.workspaceId : ""))).toEqual([
      "current",
      "main",
      "other",
    ]);
    expect(targets.find((target) => target.kind === "workspace" && target.workspaceId === "current")?.current).toBe(
      true,
    );
    expect(commands).toContainEqual(["worktree", "list", "--workspace", "current", "--json"]);
  });

  test("projects mirror only repositories Herdr tracks when roots are empty", async () => {
    const root = mkdtempSync(join(tmpdir(), TRACKED_REPOS_PREFIX));
    const api = join(root, "api");
    const apiAlias = join(root, "api-alias");
    const unopened = join(root, "unopened");
    mkdirSync(join(api, ".git"), { recursive: true });
    mkdirSync(join(unopened, ".git"), { recursive: true });
    symlinkSync(api, apiAlias);
    const herdr = herdrWith(() =>
      JSON.stringify({
        result: {
          workspaces: [
            { workspace_id: "w1", cwd: api, worktree: { repo_root: api, repo_name: "api", is_linked_worktree: false } },
            {
              workspace_id: "w2",
              cwd: apiAlias,
              worktree: { repo_root: apiAlias, repo_name: "api", is_linked_worktree: false },
            },
          ],
        },
      }),
    );

    const targets = await loadNavigationTargets("projects", { herdr, context: {}, projectRoots: [], signal: SIGNAL });

    expect(targets.map((target) => target.label)).toEqual(["api"]);
    expect(targets[0]?.kind === "project" ? targets[0].existingWorkspaceId : undefined).toBe("w1");
  });
});

describe("navigation explicit roots and active source", () => {
  test("explicit roots widen project discovery", async () => {
    const root = mkdtempSync(join(tmpdir(), TRACKED_REPOS_PREFIX));
    const api = join(root, "api");
    const unopened = join(root, "unopened");
    mkdirSync(join(api, ".git"), { recursive: true });
    mkdirSync(join(unopened, ".git"), { recursive: true });
    const herdr = herdrWith(() =>
      JSON.stringify({
        result: {
          workspaces: [
            { workspace_id: "w1", cwd: api, worktree: { repo_root: api, repo_name: "api", is_linked_worktree: false } },
          ],
        },
      }),
    );

    const targets = await loadNavigationTargets("projects", {
      herdr,
      context: {},
      projectRoots: [root],
      signal: SIGNAL,
    });

    expect(targets.map((target) => target.label).sort()).toEqual(["api", "unopened"]);
  });

  test("all mode marks every source representation as current", async () => {
    const root = mkdtempSync(join(tmpdir(), SOURCE_PREFIX));
    const project = join(root, "api");
    const feature = join(root, "feature");
    mkdirSync(join(project, ".git"), { recursive: true });
    mkdirSync(join(feature, ".git"), { recursive: true });
    const herdr = herdrWith((args) =>
      args[0] === "workspace"
        ? JSON.stringify({
            result: {
              workspaces: [
                { workspace_id: "w1", label: "api", cwd: project },
                { workspace_id: "w2", label: "feature", cwd: feature },
              ],
            },
          })
        : JSON.stringify({
            result: {
              source: { repo_root: project },
              worktrees: [
                { path: project, branch: "main" },
                { path: feature, branch: "feature" },
              ],
            },
          }),
    );

    const targets = await loadNavigationTargets("all", {
      herdr,
      context: { workspaceId: "w1", paneId: "w1:p1" },
      projectRoots: [root],
      signal: SIGNAL,
    });

    expect(targets.map((target) => [target.id, target.current]).sort()).toEqual(
      [
        [`project:${realpathSync(project)}`, true],
        ["workspace:w1", true],
        [`worktree:${project}`, true],
        [`project:${realpathSync(feature)}`, false],
        ["workspace:w2", false],
        [`worktree:${feature}`, false],
      ].sort(),
    );
  });
});
