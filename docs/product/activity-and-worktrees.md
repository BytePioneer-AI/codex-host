# Next request and Separate worktrees

These controls are part of the Web interface. Existing Group Chat routing, stop controls and the normal composer remain available.

## Open a pending request

Open **Activity view** in the sidebar. The button on each parent row shows **Question**, **Permission** or **Plan review**. Hover or focus the button for the owner and location. Use the button or press Enter to open the request. The original card is the only place to answer or approve it.

Activity orders visible requests by when this client first saw each one become actionable. A reconnect can change that order. Equal timestamps use the Session ID. An offline Host, hidden group seat, archived conversation or blank draft cannot be a destination. If another client answers first, choose again to open the next request. The shortcut never submits an answer.

## Assign separate worktrees

Use an existing local parent Thread with a committed Git workspace. Web authentication must be enabled. Only the authenticated local owner can use this action, outside safe mode.

1. Insert two different local Harness references with the `#` picker. Choose **Separate worktrees** above the composer. A normal send still uses the existing composer flow.
2. Review each task and edit the suggested branch. Optionally list repository-relative files or directories, one per line. A claim for a directory overlaps any claim below it. These declarations help detect conflicts. They do not restrict file access.
3. Choose **Preview**. Check the base commit, tasks, ownership and complete destination paths. Changes outside the commit stay in the parent. Preview does not allocate a worktree. Resolve issues and preview again if a destination or branch is unavailable. Preview also states the children's execution policy: each child runs unattended, without approval prompts and with full file, command and network access. Children do not inherit the parent's sandbox or approval settings. Starting requires the client to acknowledge that policy, so an older client that does not show it cannot start a batch.
4. Choose **Start worktrees** once. This is separate from sending the original draft. Check each result before reusing the draft.

If a response is lost, keep the dialog open and select **Check launch status**. This looks up the original request without starting any agents. If a result stays unknown, inspect the Threads and worktree folders before planning more work.

You can check progress while another agent is still starting. If the Host finds no launch record, choose **Close request and edit** to prevent a delayed start and keep your draft. Preview and confirm again to start a new request. If the original launch recorded its plan first, check its status again. Closing the request cannot cancel a recorded launch.

The Host saves each confirmed plan under `worktree-batches` in its data directory before starting any child. The data directory must support hard links so that only a complete record can claim the request ID. An interrupted write may leave a temporary file, which the Host ignores. Replaying a request uses its original destinations even if the configured worktree folder has changed. A request ID cannot be reused for a different plan. If a launch predates these records, inspect the existing Threads before starting new work.

**Started** opens the new Thread through its link. For **Failed**, inspect the message and any retained folder before editing the assignment. A changed preview requires a fresh confirmation. For an **Unknown outcome**, check local Threads and Git worktrees before creating another assignment. Closing the dialog does not cancel work or remove folders. Do not resend the full batch to recover one child.

The preview is local. It does not fetch a remote branch, add a new Git repository, copy ignored files or run project checkout hooks. Keep using the ordinary composer when a project should stay in a shared folder.
