# Releasing

1. A day or two before releasing, run the [Installer workflow](../.github/workflows/installer.yml) on `main` by hand so there is time to fix anything that fails on Windows or in the Mac app:

   ```bash
   gh workflow run installer.yml --ref main
   ```

   (Installer also runs automatically once a week on Sunday morning UTC whenever `main` has new commits.)

2. Before tagging a release whose database schema changed (or for every new release), capture and commit a private-info-safe SQL fixture (`tests/fixtures/release-<version>.sql`) built with that release's code — covering the sample, Spaces, labels, custom fields, cycles, subtasks, repeating items, pages with revisions, habits, focus sessions, saved views, pins, agent handoff/questions/proposals, Trash, long order keys, and Undo/Redo history — along with an automated upgrade test (like [`upgradeFrom170.test.ts`](../packages/core/src/__tests__/upgradeFrom170.test.ts)) so future releases always verify upgrading from real release data.

3. In a pull request, change `B4WORK_VERSION` in [`packages/contracts/src/index.ts`](../packages/contracts/src/index.ts). In the [changelog](../CHANGELOG.md), replace *Unreleased* with that version and the date, such as `1.7.1 - 2027-01-05`.

4. Wait for the automatic Release trial to pass before merging. Any pull request that changes `B4WORK_VERSION`, [`.github/workflows/release.yml`](../.github/workflows/release.yml), or [`scripts/release-notes.mjs`](../scripts/release-notes.mjs) automatically runs the [Release workflow](../.github/workflows/release.yml) as a trial — running every check, the Installer on macOS, Linux and Windows, packing `b4work.tgz`, and printing the release notes without creating a GitHub Release. *Actions → Release → Run workflow* (`gh workflow run release.yml --ref <branch>`) remains available on demand whenever you want to run a trial manually.

5. Merge the pull request, and tag the merge commit on `main`:

   ```bash
   git switch main && git pull
   git tag v1.7.1 && git push origin v1.7.1
   ```

6. The [Release workflow](../.github/workflows/release.yml) runs every check, installs B4Work on macOS, Linux and Windows, and prepares a **draft** under *Releases*, with the exact `b4work.tgz` tarball that was tried out.

7. **Publish the draft:** a repository maintainer (someone with write access) reviews the draft release notes and attached `b4work.tgz` under *Releases* and clicks **Publish release**.
   - To check whether a release is still an unpublished draft, look on the *Releases* page (unpublished drafts show a `Draft` badge and are visible only to repository writers) or run `gh release list` (which lists unpublished releases as `Draft`).
   - Do not treat or announce the version as released until the draft is published — even though `CHANGELOG.md` already has its version heading.

8. **Automatic npm publish (optional):** once a draft release is published, the `publish-npm` job in [`.github/workflows/release.yml`](../.github/workflows/release.yml) downloads the exact `b4work.tgz` attached to that GitHub Release, verifies its `package.json` name and version match the tag, and publishes it to npm with provenance (`--access public --provenance`) when enabled:
   - **Recommended (OIDC Trusted Publishing, no long-lived token):** configure this repository and `release.yml` as a Trusted Publisher for `b4work` on npmjs.com, then set the GitHub Actions repository variable `NPM_PUBLISH_ENABLED=true`.
   - **Alternative (token):** add an automation/granular `NPM_TOKEN` repository secret in GitHub Actions.
   - If neither is configured, the job skips cleanly without failing.

## If the Release workflow fails after pushing a tag

- **While the release is still unpublished** (before any draft exists, or while it is still a `Draft` under *Releases*): fix the problem in a pull request merged to `main`, delete any unpublished draft if one exists, delete the tag remotely and locally, and tag the fixed commit on `main`:

  ```bash
  git push origin :refs/tags/vX.Y.Z && git tag -d vX.Y.Z
  git switch main && git pull
  git tag vX.Y.Z && git push origin vX.Y.Z
  ```

- **Once a release has been published:** never move or delete its tag — people and cached download links may already point to it. Fix the problem on `main` and cut the next patch version instead.

**Version numbers:** the last number goes up when a version only repairs something, the middle one when there is something new. The first one goes up when people have to do something themselves after updating.
