# Merge `origin/main` into a pushed branch, never force-push

To catch a pushed branch up with `main`, merge: `git fetch origin`, `git merge origin/main`, resolve conflicts, run the checks, `git push origin HEAD:<branch>`. A normal push is a fast-forward, and nothing a reviewer, a CI run or another session has seen gets rewritten. PRs are squash-merged, so merge commits on a branch never reach `main`.

## The rule

Force-pushing is not allowed: `git push --force`, `-f`, `--force-with-lease`, and a `+refspec` all count. A force-push can destroy commits a reviewer or a CI run has already seen, and a review verdict is bound to a SHA that a rewrite makes unreachable. If a push is rejected as non-fast-forward, merge instead.

- A plan or spawn prompt never says "rebase onto `origin/main`" for a pushed branch. Say "merge `origin/main` into the branch".
- Rebasing a branch that has not been pushed yet is fine.
