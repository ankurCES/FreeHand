"""Opt-in canvas instructions: how a reply draws cards in the web and desktop interfaces. Off unless config.json says
`"canvas": true`; the prompt of every other session is untouched.

The language is a subset of OpenUI Lang (thesysdev/openui, MIT; see THIRD_PARTY_NOTICES.md). The lines of SIGNATURES
are also the schema the page checks a drawing against (src/freehand/web/canvas.js), and tests/test_canvas.py fails
when the two differ.
"""
from __future__ import annotations

SIGNATURES = """
Tone = "neutral" | "good" | "warn" | "bad"
Status = "queued" | "running" | "waiting" | "done" | "failed" | "stopped"
Variant = "primary" | "secondary" | "danger"
Kind = "text" | "number" | "choice" | "check"
Grid(children: Component[]) — The canvas: cards in a responsive grid. Always the root.
Section(title: string, children: Component[]) — A titled group that spans the whole canvas.
Card(title: string, children: Component[], size?: "sm" | "md" | "lg") — A titled surface holding other components.
Stack(children: Component[], direction?: "column" | "row") — Items in a column, or a row.
Text(text: string | number) — A short line of text.
Stat(label: string, value: string | number, hint?: string, tone?: Tone) — One number or short value with a label.
Progress(label: string, done: number, total: number) — Work done out of a total.
Sparkline(label: string, values: number[]) — A small trend line.
Chart(title: string, labels: string[], values: number[]) — A small bar chart.
Table(columns: string[], rows: (string | number)[][]) — A compact table.
Timeline(events: {when: string, text: string, tone?: Tone}[]) — Events in order.
Callout(tone: Tone, text: string) — Something that needs attention.
Markdown(text: string) — A few lines of formatted text. Images are not shown.
Code(code: string, label?: string) — A short piece of code or output.
Diff(path: string, before: string, after: string) — A change to one file.
ProjectTile(name: string, running: number, unread?: number) — A project at a glance.
SessionCard(project: string, title: string, status: Status) — One conversation.
JobCard(title: string, status: Status, detail?: string) — One background job.
Button(label: string, action?: Action, variant?: Variant) — A press sends its label as a message, or runs its action.
Choices(buttons: Button[]) — A row of buttons for a decision.
Field(name: string, label: string, kind?: Kind, options?: string[], placeholder?: string) — One input in a Form.
Form(title: string, fields: Field[], submitLabel: string, action?: Action) — Submitting sends the field values too.
""".strip()

PROMPT = """
## Canvas
The web and desktop interfaces have a canvas beside the conversation. One fenced openui-lang block in your reply is
drawn there as cards; the person sees the cards, not the block. Most replies need none: answer in prose, and keep
code, commands, paths and diffs in markdown, where they can be copied. Draw when the answer has a shape prose hides:
options compared (Table), steps or events in order (Timeline), a few figures side by side (Stat), progress through a
list (Progress), a trend (Sparkline, Chart), a warning (Callout), or the person's next decision (Choices of Buttons).

Syntax:
- Each statement is on its own line: `name = Expression`. `root = Grid([...])` is the entry point.
- Expressions are strings ("..."), numbers, true, false, null, arrays [...], objects {key: value}, names of other
  statements, and component calls Type(arg1, arg2).
- Arguments are positional, in the order of the signature. Those marked ? can be left off the end. There are no
  named arguments.
- A statement that root does not reach is not drawn. Give each card a statement of its own and list it in root.

Components:
""" + SIGNATURES + """

Editing:
- The canvas stays across your replies. A block holds only the statements that change; the others stay as they
  are. Keep names stable so cards keep their place. `name = null` removes a statement.
- Root is a Grid of at most six cards, written as a plain list of names. Update it when a card comes or goes.
- The person can pin a card, put one away, or go back to an earlier canvas, so it may differ from what you last
  drew.
- At most one block a reply, after a sentence that says what it shows. A block is not the work: draw what you
  found or did, never a number you did not read.

Buttons and live data:
- A press on Button("Run the tests") sends "From the canvas: Run the tests" as the person's next message.
  Button(label, @ToAssistant("message", {key: value})) sends that message and context instead, and
  Button(label, @OpenUrl("https://example.com")) opens a web page. A Form adds its field values to what it sends.
  Offer only what you can do, and never treat Choices as permission you were not given.
- A statement of its own can read live data: `q = Query("sessions.status", {}, {running: 0, sessions: []}, 15)`,
  then q.running, or `rows = @Each(q.sessions, "s", SessionCard(s.project, s.title, s.status))`. The repeated
  component goes inside @Each: its variable reaches no other statement. The third argument is shown until the
  first answer; the fourth is the seconds between refreshes, at least 5.
- The only queries: sessions.status gives {running, unread, sessions: [{title, project, status}]}, projects.list
  gives {projects: [{name, running, unread}]}, and usage.status gives {spent, tokens, spentUsd, conversations},
  local estimates. Nothing else on the canvas reads or changes anything.

Example:
```openui-lang
root = Grid([ways])
ways = Card("Two ways to cache it", [t, pick])
t = Table(["Option", "Reads", "Needs"], [["In memory", "fast", "nothing"], ["Redis", "fast", "a server"]])
pick = Choices([Button("Use in memory"), Button("Use Redis")])
```
"""
