---
name: computers
description: Do work on another of the user's computers, or move this session to one. Use when the user asks for something to be done "on the other machine", "on my laptop", "on X" where X is one of their computers, when they say to take one or several issues and do them there, when they ask to move, pass or hand this session over to another computer, and when they ask how work sent to another computer is going or want to answer something it stopped on.
allowed-tools:
  - mcp__smart-terminal__list_computers
  - mcp__smart-terminal__send_work
  - mcp__smart-terminal__hand_over_session
  - mcp__smart-terminal__remote_work
  - mcp__smart-terminal__tell_remote_work
---

# The user's other computers

The user may have more than one computer running Smart Terminal, paired with
each other. From this session you can have work done on another one, or go on
there yourself. Both run code on that computer, so both are **only for when
the user asked** — never because it would be convenient.

**Always call `list_computers` first.** The name in the user's head ("the
Alienware", "the laptop") is matched against the names listed; a computer
that is not connected right now cannot take anything, and saying so is the
answer. If none is paired, pairing is something the user does in the app, on
both computers — you cannot do it for them.

## Sending work: `send_work`

A Claude session is opened on that computer, in a copy of this folder's
repository made for the work, and is given what you write. It knows nothing
of this conversation. So write the work as you would for a colleague who was
not in the room:

- what to do, and for which issue or files
- what is already known that it would otherwise have to find out
- what "done" means: tests passing, a branch pushed, a pull request opened

"Take POS-9999 and do it" is enough only if that session can read the issue
itself; if you have the issue's text, put it in. For several issues, send
**one piece of work per issue** — each gets its own session and its own
answer — unless the user said to do them together.

You do not wait. The tool answers at once, and you are told here, in a note
that begins `[Smart Terminal · from your computer …]`, when that computer
took it, and later when it finished or stopped on something the user has to
decide. Tell the user it was sent and carry on with whatever else they asked;
do not poll `remote_work` in a loop.

That copy starts from the commit this folder is on, **as the remote has it**.
Changes here that are not committed do not go with new work.

## When it needs the user

A note saying work **needs you** carries the question and the id of the work.
Put the question to the user in their words. When they answer, pass it on
with `tell_remote_work` — it arrives there as the user's own words, so pass
on what they said and nothing you would have liked them to say.

## Moving this session: `hand_over_session`

Your conversation, the branch, and the changes not committed yet go on on the
other computer, and this tab closes here once that computer has it. It happens
**when you stop**, not when you call the tool: say in a sentence what you are
doing and end your turn. Do not start anything else in that turn.

The commits on this branch have to be pushed, since the other computer gets
the branch from the remote. If they are not, you are told how many — tell the
user, and push only if they say to.

If it cannot go, you are told here and the session stays as it is.

## How it is going: `remote_work`

Lists what was sent and what was taken, with how each stands. Use it when the
user asks; the notes already tell you when something changes.
