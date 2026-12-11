/**
 * Added (round 8): saved and plugin workflows that appear (or go) while a session is open reach it
 * without reopening it. A session's commands are otherwise listed once, in its snapshot, so this
 * event carries the workflow commands it now has, whole, each time that set changes: a client
 * replaces the commands it holds with `workflow: true` by these. Its other commands (dawg's own,
 * skills, custom commands) keep their names first, as in the snapshot, so a workflow command whose
 * name one of them already has is not run as a workflow.
 *
 * In its own file because it needs `CommandInfoSchema` from common.ts, which imports workflows.ts.
 * Not stored: a resumed session's snapshot lists its commands as they are then.
 */
import { z } from "zod";
import { CommandInfoSchema, SessionIdSchema, TimestampSchema } from "./common.ts";

export const WorkflowCommandsUpdatedEventSchema = z.object({
  sessionId: SessionIdSchema,
  seq: z.number().int().positive(),
  time: TimestampSchema,
  /** Every saved and plugin workflow the session can run as a command now; each has `workflow: true`. */
  commands: z.array(CommandInfoSchema.extend({ workflow: z.literal(true) })),
});
export type WorkflowCommandsUpdatedEvent = z.infer<typeof WorkflowCommandsUpdatedEventSchema>;
