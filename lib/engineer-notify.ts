export const ENGINEER_NOTIFY_MODES = [
  { id: "all", label: "All notifications", description: "Email and in-app alerts for every update that concerns you." },
  { id: "selective", label: "Selective", description: "Choose which updates you want." },
  { id: "off", label: "Off", description: "Do not send personal notifications." },
] as const

export const ENGINEER_NOTIFY_TYPES = [
  { id: "assignedDuty", label: "Assigned duty", description: "When a job is assigned to you" },
  { id: "scheduledReminder", label: "Scheduled reminders", description: "The morning a job is due, and overdue jobs" },
  { id: "leaveApproval", label: "Leave approval", description: "When leave is approved or declined" },
  { id: "ticketAssigned", label: "Tickets and requests", description: "Fault reports and tickets that need you" },
  { id: "jobUpdates", label: "Job updates", description: "When a job is started or completed" },
  { id: "expenseUpdates", label: "Expense claims", description: "When a claim is reviewed" },
  { id: "toolUpdates", label: "Tools of work", description: "When a tool request is reviewed" },
] as const

export type EngineerNotifyMode = (typeof ENGINEER_NOTIFY_MODES)[number]["id"]
export type EngineerNotifyType = (typeof ENGINEER_NOTIFY_TYPES)[number]["id"]

export type EngineerNotifyPrefs = {
  mode: EngineerNotifyMode
  types: Record<EngineerNotifyType, boolean>
}

export function defaultEngineerNotifyPrefs(): EngineerNotifyPrefs {
  return {
    mode: "all",
    types: Object.fromEntries(ENGINEER_NOTIFY_TYPES.map((item) => [item.id, true])) as Record<
      EngineerNotifyType,
      boolean
    >,
  }
}
