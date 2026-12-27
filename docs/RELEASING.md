# Releasing

1. Before tagging a release whose database schema changed (or for every new release), capture and commit a private-info-safe SQL fixture (`tests/fixtures/release-<version>.sql`) built with that release's code — covering the sample, Spaces, labels, custom fields, cycles, subtasks, repeating items, pages with revisions, habits, focus sessions, saved views, pins, agent handoff/questions/proposals, Trash, long order keys, and Undo/Redo history — along with an automated upgrade test (like [`upgradeFrom170.test.ts`](../packages/core/src/__tests__/upgradeFrom170.test.ts)) so future releases always verify upgrading from real release data.
2. In a pull request, change `B4WORK_VERSION` in [`packages/contracts/src/index.ts`](../packages/contracts/src/index.ts). In the [changelog](../CHANGELOG.md), replace *Unreleased* with that version and the date, such as `1.7.0 - 2027-01-05`.
3. Try everything before merging: open *Actions → Release → Run workflow* and choose the branch. This makes the package and the notes, but no release.
4. Merge, and tag it:

   ```bash
   git switch main && git pull
   git tag v1.7.0 && git push origin v1.7.0
   ```

5. The [Release workflow](../.github/workflows/release.yml) runs every check, installs B4Work on macOS, Linux and Windows, and prepares a draft under *Releases*, with exactly the files that were tried out.
6. Read the draft, and publish it. Until then, only people who can write to the repository see it.

**Version numbers:** the last number goes up when a version only repairs something, the middle one when there is something new. The first one goes up when people have to do something themselves after updating.
