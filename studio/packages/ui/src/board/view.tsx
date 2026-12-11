import { Fragment } from "react";
import { call } from "../host/client.js";
import { mailByTask } from "../collab/useInbox.js";
import { checklistByTask } from "../collab/ChecklistPanel.js";
import { Board } from "./Board.js";
import { featureOn } from "../lib/features.js";
import type { BoardPanel, ViewDef } from "../shell/views.js";

/** The board: the tasks in scope by recent activity, under the panels other features add (scheduler proposals). */
export function boardView(panels: readonly BoardPanel[]): ViewDef<"board"> {
  return {
    kind: "board",
    // 2026-12-01: a task opened from nowhere counts as the list's (listView), not the board's.
    tab: { label: "看板", open: () => ({ kind: "board" }) },
    render: (_view, ctx) => {
      const { link, state, scope, data, setView } = ctx;
      return (
        <>
          {panels.map((panel, i) => featureOn(ctx.disabled, panel.feature) && <Fragment key={i}>{panel.render(ctx)}</Fragment>)}
          <Board
            link={link}
            tasks={state.tasks}
            sessions={state.sessions}
            workspaces={state.workspaces}
            topics={state.topics}
            scope={scope}
            onOpen={(task) => setView({ kind: "task", taskId: task.id })}
            onDone={(task) => void call(link, "PATCH /api/tasks/:id", { id: task.id }, { column: "done" }).catch(() => undefined)}
            onArchive={async (tasks) => {
              const failed = [];
              for (const task of tasks) {
                try {
                  await call(link, "POST /api/tasks/:id/archive", { id: task.id }, undefined, { idleOnly: "1" });
                } catch {
                  failed.push(task);
                }
              }
              return failed;
            }}
            mail={mailByTask(data.unreadMail, state.sessions)}
            decisions={data.decisionsByTask}
            checklist={checklistByTask(data.checklist)}
          />
        </>
      );
    },
  };
}

