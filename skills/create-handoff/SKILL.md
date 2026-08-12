---
name: create-handoff
description: Use when the user wants to turn current work into a structured, reviewable handoff draft.
---

# Create a Work Handoff

Workflow:

1. Call `kb_status` and verify the required knowledge is approved.
2. Call `handoff_prepare` with the handoff subject and separate queries for each important business area.
3. Use `kb_get` when exact wording or surrounding context matters.
4. Collect and confirm:

- current status;
- completed work;
- pending actions, owners, and deadlines;
- risks and blocking conditions;
- confirmed contacts;
- decisions and reasons;
- source files and page references.

5. Keep the evidence `chunkId` on every item supported by the knowledge base. Items that come only from the current conversation must have an empty source list and be described as unverified conversation input.
6. Do not invent contacts, deadlines, owners, decisions, or completion status. A contact can be marked confirmed only when it exists in `approved/contacts.csv`.
7. Show the complete proposed handoff to the user. Call `create_handoff` only after explicit confirmation.
8. The saved file remains a draft. Only the user can approve it with `/handoff-approve <id>`.
