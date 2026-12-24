# Auto-merge rules: FlowSpec

An automated merge check reads this file from the base branch of a pull request and says whether the
PR could merge without a maintainer. It runs in shadow mode: it reports a verdict and merges nothing.
A maintainer merges every PR.

A merge to main runs `.github/workflows/release.yml`. semantic-release reads the commits since the
last tag and, when one calls for a release (`feat`, `fix`, `perf`, `revert` or a breaking change), publishes the
package to npm. A code change can reach users minutes after a merge, so these rules allow
documentation only.

## What a passing verdict requires

- Every required check concluded `success` on the PR head. `neutral` and `skipped` do not count.
- At most 200 changed lines and 8 files.
- Every file is in `allow_paths` and none is in `deny_paths`. `.github/**`, `CLAUDE*.md`,
  `AGENTS*.md` and `.claude/**` are always denied.
- None of the `deny_kinds` applies, and the PR body has a `Refs #n` to an issue labelled `agent`.

Use a `docs:` commit type for documentation. A `fix:` or `feat:` commit publishes a release even when
it changes only documentation.

```yaml
max_changed_lines: 200  # small enough to read in one sitting
max_changed_files: 8  # keeps a PR to one focused change
required_checks:
  - "test"  # lint, typecheck, build, bun test and the e2e spec
  - "Validate Commit Messages"  # commit types decide whether a merge publishes
  - "OKtoMerge / Review"  # passes only on an approving review; a comment concludes neutral
allow_paths:
  - "docs/**"  # specification and testing guide
  - "README.md"  # root readme
deny_paths:
  - "src/**"  # published code: a merge can release it to npm
  - "test/**"  # tests guard the published code
  - "specs/**"  # flow specs are the expected behaviour
  - "{package.json,bun.lock,.releaserc.json,.commitlintrc.yml}"  # dependencies and release config
  - "CHANGELOG.md"  # release history
  - "**/.env*"  # secrets
  - "**/CLAUDE*.md"  # agent instructions, root or nested
  - "**/AGENTS*.md"  # agent instructions, root or nested
  - "**/.claude/**"  # agent settings, root or nested
  - "**/{SKILL,GEMINI}.md"  # other agent instruction files
  - "AUTO_MERGE.md"  # a PR must not loosen the rules it is judged by
deny_kinds:
  - new_or_bumped_dependency  # any package.json or lockfile change
  - test_deleted_skipped_or_loosened  # deleted test, added skip/only, or fewer assertion lines
  - expected_value_edited  # a removed or edited assertion line in a test file
  - route_action_added_or_changed
  - missing_issue_reference  # PR body must say Refs #n to an issue labelled agent
```
