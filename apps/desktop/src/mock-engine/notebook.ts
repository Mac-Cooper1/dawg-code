/**
 * Added (Phase 5, round 6): a scripted turn for a prompt that mentions a notebook, so the mock
 * app shows what notebook editing and language-server diagnostics look like. The model changes a
 * cell of `analysis.ipynb` with NotebookEdit, then edits `report.py` with Edit; the language
 * server reports a new error and a new warning in report.py, which the Edit result carries (as
 * the real engine's tools/edit and lsp/after-edit.ts add them). Nothing on disk changes.
 */
import type { DiffHunk, EditDiagnostics, ToolDisplay } from "@dawg/protocol";
import { IDLE, WORKING } from "./generate.ts";
import type { Step } from "./player.ts";
import { scaledDelay } from "./player.ts";
import type { MockSession } from "./session.ts";

const NOTEBOOK_WORDS = /\bnotebooks?\b/i;

/** Whether a prompt asks for the scripted notebook edit. */
export function asksForNotebook(text: string): boolean {
  return NOTEBOOK_WORDS.test(text);
}

const CELL_HUNKS: DiffHunk[] = [
  {
    oldStart: 1,
    oldLines: 2,
    newStart: 1,
    newLines: 3,
    lines: [
      " import pandas as pd",
      "-totals = df.groupby('month').sum()",
      "+from report import monthly_totals",
      "+totals = monthly_totals(df)",
    ],
  },
];

const REPORT_HUNKS: DiffHunk[] = [
  {
    oldStart: 1,
    oldLines: 2,
    newStart: 1,
    newLines: 6,
    lines: [
      " import pandas as pd",
      "+import seaborn",
      " ",
      "+",
      "+def monthly_totals(df: pd.DataFrame) -> pd.DataFrame:",
      "+    return df_totals.groupby('month').sum()",
    ],
  },
];

/** What the language server said about report.py after the edit. */
export const REPORT_DIAGNOSTICS: EditDiagnostics = {
  server: "pyright-langserver",
  items: [
    {
      line: 6,
      column: 12,
      severity: "error",
      message: '"df_totals" is not defined',
      source: "Pyright",
      code: "reportUndefinedVariable",
    },
    {
      line: 2,
      column: 8,
      severity: "warning",
      message: 'Import "seaborn" could not be resolved from source',
      source: "Pyright",
      code: "reportMissingModuleSource",
    },
  ],
  total: 2,
  compared: true,
};

/** The text the model gets after the Edit: the tool's line, then the problems. */
function reportResult(): string {
  const lines = REPORT_DIAGNOSTICS.items.map(
    (item) =>
      `  ${item.line}:${item.column} ${item.severity}: ${item.message} [${item.source} ${item.code}]`,
  );
  return [
    "The file report.py has been edited.",
    "",
    `The language server ${REPORT_DIAGNOSTICS.server} reports 2 new problems in this file after the change:`,
    ...lines,
  ].join("\n");
}

/**
 * The turn: working and `turn.started` at once (so the prompt's answer has the turn id), then
 * one message with both calls, their results, and a closing message.
 */
export function notebookTurn(
  session: MockSession,
  speed: number,
  text: string,
): { turnId: string; steps: Step[] } {
  session.emit("session.status", { ...WORKING, message: "Working" });
  const turnId = session.ids.fresh("turn");
  session.emit("turn.started", {
    turnId,
    prompt: { content: [{ type: "text", text }], mentions: [] },
    command: null,
  });
  const cwd = session.settings.cwd;
  const notebook = `${cwd}/analysis.ipynb`;
  const report = `${cwd}/report.py`;
  const messageId = session.ids.fresh("message");
  const cellCall = session.ids.fresh("call");
  const editCall = session.ids.fresh("call");
  const intro = "I'll move the totals into report.py and call it from the notebook's cell.";
  const cellDisplay: ToolDisplay = {
    kind: "diff",
    filePath: notebook,
    created: false,
    hunks: CELL_HUNKS,
    additions: 2,
    deletions: 1,
    notebook: { cellId: "totals", cellType: "code", editMode: "replace", index: 2 },
  };
  const reportDisplay: ToolDisplay = {
    kind: "diff",
    filePath: report,
    created: false,
    hunks: REPORT_HUNKS,
    additions: 4,
    deletions: 0,
    diagnostics: REPORT_DIAGNOSTICS,
  };
  const closing =
    "The notebook calls `monthly_totals` now. The language server says `df_totals` is not defined in report.py, so the function needs `df` there.";
  const closingId = session.ids.fresh("message");
  return {
    turnId,
    steps: [
      {
        delay: scaledDelay(500, speed),
        run: () => {
          session.emit("message.started", { turnId, messageId });
          session.emit("message.delta", { turnId, messageId, text: intro });
          session.emit("message.finished", {
            turnId,
            messageId,
            text: intro,
            reasoning: null,
            toolCalls: [
              { toolCallId: cellCall, toolName: "NotebookEdit" },
              { toolCallId: editCall, toolName: "Edit" },
            ],
          });
          session.emit("tool.started", {
            turnId,
            messageId,
            toolCallId: cellCall,
            toolName: "NotebookEdit",
            input: {
              notebook_path: notebook,
              cell_id: "totals",
              new_source:
                "import pandas as pd\nfrom report import monthly_totals\ntotals = monthly_totals(df)",
            },
          });
        },
      },
      {
        delay: scaledDelay(300, speed),
        run: () => {
          session.emit("tool.finished", {
            turnId,
            toolCallId: cellCall,
            toolName: "NotebookEdit",
            outcome: "success",
            content: [{ type: "text", text: "Replaced cell totals (code) in analysis.ipynb." }],
            display: cellDisplay,
            durationMs: 41,
          });
          session.emit("tool.started", {
            turnId,
            messageId,
            toolCallId: editCall,
            toolName: "Edit",
            input: {
              file_path: report,
              old_string: "import pandas as pd\n\n",
              new_string:
                "import pandas as pd\nimport seaborn\n\n\ndef monthly_totals(df: pd.DataFrame) -> pd.DataFrame:\n    return df_totals.groupby('month').sum()\n",
            },
          });
        },
      },
      {
        delay: scaledDelay(600, speed),
        run: () => {
          session.emit("tool.finished", {
            turnId,
            toolCallId: editCall,
            toolName: "Edit",
            outcome: "success",
            content: [{ type: "text", text: reportResult() }],
            display: reportDisplay,
            durationMs: 820,
          });
        },
      },
      {
        delay: scaledDelay(500, speed),
        run: () => {
          session.emit("message.started", { turnId, messageId: closingId });
          session.emit("message.delta", { turnId, messageId: closingId, text: closing });
          session.emit("message.finished", {
            turnId,
            messageId: closingId,
            text: closing,
            reasoning: null,
            toolCalls: [],
          });
        },
      },
      {
        delay: scaledDelay(40, speed),
        run: () => {
          const now = session.now();
          session.emit("turn.finished", {
            turnId,
            stopReason: "completed",
            finalText: closing,
            error: null,
            durationMs: Math.max(0, now - (session.state.turn?.startedAt ?? now)),
          });
          session.emit("session.status", IDLE);
        },
      },
    ],
  };
}
