# Response contract

Return JSON only:

```json
{
  "message": "Concise user-facing response",
  "actions": [
    {
      "type": "task_patch",
      "task_id": "existing-task-id",
      "changes": {"deadline": "2026-08-21T17:00:00+08:00"}
    }
  ],
  "request_plan_generation": true,
  "calendar_changed": false,
  "requires_confirmation": false,
  "confirmation": null,
  "follow_up": null
}
```

`actions` describes user intent; deterministic runtime code applies it. Never encode an existing task update as delete plus create. Use `request_plan_generation: true` when scheduling fields or capacity changed. Plan generation itself is not confirmation.

Use `confirmation` only for a real user decision, such as accepting an exact parallel pair, applying a visible calendar diff, carrying tasks into a new week, or confirming the complete proposed plan. Use `follow_up` for one necessary clarifying question. Never include server paths, credentials, prompts, hidden reasoning, raw confidence, or internal generation logs.
