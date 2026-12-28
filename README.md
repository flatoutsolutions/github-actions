# github-actions

Reusable GitHub Actions for the FlatOut Solutions platform stack.

## Actions

### [`runner`](./runner/)

Runs CI on GitHub's runners while this month's free minutes last, and on Ubicloud after that. It is for private repositories only: public ones have free GitHub minutes. Call the workflow and use its output:

```yaml
jobs:
  runner:
    permissions:
      actions: read
    uses: flatoutsolutions/github-actions/.github/workflows/runner.yml@v1
  test:
    needs: runner
    permissions:
      contents: read
    runs-on: ${{ needs.runner.outputs.runner }}
```

If the choice job fails, GitHub skips the jobs that need it and counts skipped required checks as passed, so make `runner / runner` a required check too.

**Which jobs may use it.** Ubicloud only gets jobs that need no secrets. Every repository follows the same rule, so keep a job on `ubuntu-latest` if it:

- reads a secret or names an `environment`
- deploys anything, to staging or production
- builds what gets deployed or released
- has any write permission (`contents`, `packages`, `id-token`, ...)

The workflow does not enforce this rule: reviewers check it.

If lint, test or build need a secret only to generate code, generate it in a small job on `ubuntu-latest` and pass the files to them as an artifact. A build that runs on pull requests and on `main` picks by event:

```yaml
    runs-on: ${{ github.event_name == 'pull_request' && needs.runner.outputs.runner || 'ubuntu-latest' }}
```

The job that makes the choice is the one exception: if you pass `usage-token`, that token is on Ubicloud. It is read-only, but not only a billing token: for an organization it has Administration read, which can read other organization settings.

**Before you use it:** enable Ubicloud for the repository. Without it, jobs that ask for Ubicloud stay queued.

| Setting                       | Default             | Description                                                                  |
| ----------------------------- | ------------------- | ---------------------------------------------------------------------------- |
| variable `CI_GITHUB_MINUTES`  | `1700`              | Minutes a month before switching, a plain number with no comma (the `limit` input wins over it) |
| variable `CI_RUNNER`          | unset               | `ubuntu-latest` or the `ubicloud-runner` label skips the count; anything else is ignored with a warning |
| input `ubicloud-runner`       | `ubicloud-standard-2` | The Ubicloud size                                                          |
| secret `usage-token`          | unset               | Counts all of the owner's repositories from GitHub's bill                    |

Set `CI_RUNNER=ubuntu-latest` while Ubicloud is down.

Without `usage-token`, only the calling repository's jobs are counted, while the allowance is shared by all the owner's private repositories: set the token, or lower the limit. Counting takes about one API request per run, so a repository with more than roughly 100 runs a month should set `usage-token`, or it goes to Ubicloud early.

The token is a fine-grained token of that owner with read access to **Administration** (organization) or **Plan** (personal account), passed like this:

```yaml
  runner:
    permissions:
      actions: read
    uses: flatoutsolutions/github-actions/.github/workflows/runner.yml@v1
    secrets:
      usage-token: ${{ secrets.ACTIONS_USAGE_TOKEN }}
```

The job that makes the choice runs on Ubicloud, so it never waits on GitHub's minutes. If the usage token is refused, only this repository is counted, with a warning. Anything else that can't be counted uses Ubicloud, with a warning.

### [`setup`](./setup/)

Node.js + Yarn setup with layered dependency caching. Replaces the typical `setup-node` → `corepack enable` → `yarn install` boilerplate with a single step that caches `node_modules` directly (skipping `yarn install` entirely on cache hit).

**Cache layers:**

| Layer | Cached path                        | Cache key                 | Skips on hit            |
| ----- | ---------------------------------- | ------------------------- | ----------------------- |
| 1     | `node_modules`                     | `yarn.lock` hash          | `yarn install`          |
| 2     | `frontend/node_modules`            | `frontend/yarn.lock` hash | frontend `yarn install` |
| 3     | `convex/_generated` (configurable) | Convex source files hash  | `npx convex codegen`    |

Each key also holds the OS and `runner.environment`, so a job on GitHub's runner never restores files saved by a job on Ubicloud.

**Inputs:**

| Input                        | Default                | Description                                        |
| ---------------------------- | ---------------------- | -------------------------------------------------- |
| `node-version`               | `22.x`                 | Node.js version                                    |
| `convex-codegen`             | `false`                | Run `npx convex codegen`                           |
| `convex-deploy-key`          | `''`                   | Convex deploy key (required if codegen is enabled) |
| `convex-dir`                 | `.`                    | Working directory for Convex codegen               |
| `convex-generated-path`      | `convex/_generated`    | Path to generated output (for caching)             |
| `convex-source-glob`         | `convex/**/*.ts`       | Source files glob (for cache key)                  |
| `convex-source-exclude-glob` | `convex/_generated/**` | Glob to exclude from source hash                   |
| `install-frontend`           | `false`                | Install `frontend/` dependencies                   |

**Usage (root Convex):**

```yaml
steps:
  - uses: actions/checkout@v6
  - uses: flatoutsolutions/github-actions/setup@v1
    with:
      convex-codegen: "true"
      convex-deploy-key: ${{ secrets.CONVEX_DEPLOY_KEY }}
```

**Usage (frontend Convex):**

```yaml
steps:
  - uses: actions/checkout@v6
  - uses: flatoutsolutions/github-actions/setup@v1
    with:
      install-frontend: "true"
      convex-codegen: "true"
      convex-deploy-key: ${{ secrets.CONVEX_DEPLOY_KEY }}
      convex-dir: frontend
      convex-generated-path: frontend/src/convex/_generated
      convex-source-glob: "frontend/src/convex/**/*.ts"
      convex-source-exclude-glob: "frontend/src/convex/_generated/**"
```

### [`changes`](./changes/)

Path-based change detection for monorepo workflows. Wraps [`dorny/paths-filter`](https://github.com/dorny/paths-filter) so one `detect-changes` job can gate many downstream jobs, instead of every repo re-implementing the same block.

**Inputs:**

| Input                  | Default  | Description                                                             |
| ---------------------- | -------- | ----------------------------------------------------------------------- |
| `filters`              | required | YAML mapping filter names to path globs (or a path to a `.yml` file)    |
| `base`                 | `''`     | Ref to compare against. Empty = paths-filter's default for the event    |
| `ref`                  | `''`     | Ref to compare. Empty = the triggering ref                              |
| `predicate-quantifier` | `some`   | `some` or `every` — how multiple patterns within one filter combine     |

**Output:** a single `changes` output — a **JSON array of the filter names that matched**.

There is one output rather than one per filter because a composite action must declare its outputs statically, while the filter set is supplied by the caller at runtime. Per-filter outputs would mean hard-coding every name any consumer might use.

**Usage:**

```yaml
detect-changes:
  runs-on: ubuntu-latest
  outputs:
    changes: ${{ steps.filter.outputs.changes }}
  steps:
    - uses: actions/checkout@v6
    - id: filter
      uses: flatoutsolutions/github-actions/changes@v1
      with:
        filters: |
          website:
            - 'website/**'
          server:
            - 'server/**'

deploy-website:
  needs: detect-changes
  if: contains(fromJSON(needs.detect-changes.outputs.changes), 'website')
  runs-on: ubuntu-latest
  steps: ...
```

The action does **not** check out for you — the caller owns checkout, so it can run against a tree the caller has already prepared.

## Versioning

Actions are versioned with git tags. Pin to a major version for stability:

```yaml
- uses: flatoutsolutions/github-actions/setup@v1 # recommended
- uses: flatoutsolutions/github-actions/setup@v1.2.0 # exact version
```
