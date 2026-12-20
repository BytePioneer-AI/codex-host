# Room tasks and owner feedback

In a local Web session, open a Group Chat as its authenticated local owner. The task controls require a compatible Host outside safe mode. Regular chat, mentions, leader routing, quoting, and message delivery work independently.

## Assign a task

1. Use the task action on a public message. System and restricted messages are ineligible.
2. Choose one active local member, a deliverable and a completion check. Optionally add prerequisites and repository-relative paths. A directory claim includes its children. Paths describe the agreement with the agent. They do not restrict filesystem permissions.
3. Save. Open **Tasks** in the room header to check the owner, source message and prerequisites. A task does not change the room leader. A member may have one unfinished task in the room.
4. Select **Start** when ready. Only the saved instructions and task references go to the owner's existing Thread. A prerequisite counts as complete after acceptance. A newly ready task waits for its own Start.

At 64 tasks, creating a task moves one eligible finished task into the room’s on-disk archive. A task stays on the board if another task needs it or an attempt is unresolved. The archive retains history and evidence for up to 256 tasks. Archived tasks are excluded from the board and feedback matching. If the archive is full or no task can move safely, creation stops without deleting history.

## Check the outcome

**Refresh** checks the recorded attempt. Expand its history to see the Host, Thread, Turn and reason. Open the owner's Thread to inspect the result. A completed Turn goes to **Review**. Choose **Accept** and enter evidence to mark it **Done**. Keep evidence suitable for the room. Private responses are not copied into task history.

After an interruption, reload the board and refresh the recorded attempt. A verified failure can be retried explicitly. A retry gets its own receipt. A missing or uncertain receipt stays unknown, even if another Turn succeeds later.

If the Host stopped before saving the Turn ID, check the original owner's Thread and verify the deliverable against the completion check. Only when you can confirm the work, choose **Verify manually**, enter the evidence and select **Accept verified work**. This marks the task **Done** and unblocks its dependents. The attempt remains unknown. No work starts or repeats. If you cannot verify the work, leave it unresolved.

**Stop tracking** leaves the agent's Turn alone. It does not cancel work. A stopped prerequisite still blocks dependants. Edit an eligible task to change its assignment. A new member with the same name does not inherit it. A stale edit requires reloading the board.

## Give feedback from a diff

Select lines in a tracked text diff, enter your note and choose **Draft for owner**. Check the room, owner, Thread, task, branch, file, range and message. Choose **Send** separately. You can still quote the selection into chat.

Use an attached branch and the repository root as the owner's working folder. The Host requires one matching path claim across local rooms. Finished tasks still count and stopped tasks do not. A private child or separate worktree does not inherit an assignment. Subfolders, detached HEAD, unsupported files and ambiguous claims can prevent a preview.

The preview expires in five minutes or when the Host restarts. The Host must begin sending before expiry, even if you confirmed earlier. Changes to the board, owner or diff can invalidate it. Select the current lines again. If delivery is unknown, inspect the Thread before creating another draft. Confirmation protects one preview against repeated clicks. A new draft is a different request.

## Local recovery and rollback

Task records are stored under `room-tasks` in the Host data directory. Keep them with the Host's local backup. To pause new actions, create an empty file named `READ_ONLY` with no extension inside that directory. Reload the board. The marker keeps the task list visible and blocks new changes and owner feedback. Remove only that marker and reload to re-enable actions. It does not stop running Turns or change the group wake queue. The packaged launcher filters inherited environment variables, so use the file for packaged builds.
