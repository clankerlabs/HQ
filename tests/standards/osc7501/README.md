# OSC 7501 grammar, as data

What this folder is: the grammar and the limits of the Program Status Protocol (OSC 7501), revision 0.4,
written down as data (`grammar.json`) and read by a strict parser (`parser.mjs`) that only tests use.

- Specification: "Program Status Protocol (OSC 7501)", revision 0.4, by Superlogical, 2026-10-10. The
  specification states no licence, so this folder does not copy its text: it restates the grammar's
  facts (the characters, the keys, the states, the limits) in its own words and its own format, and the
  data names the revision it follows. Read the specification itself for what each state means.
- The parser is written for this repository (Apache-2.0, like the rest of it).
- Used by: `packages/coordinator/test/status-osc.test.mjs`, which feeds it every report the runner can
  write, in the plain form and in tmux's passthrough, and by the gateway's end-to-end test of
  `coordinator agent run` on a terminal.
- The parser is stricter than a terminal on purpose: an unknown or repeated key, a value outside the
  character set, a record past a limit and text with a control character are all refused, so the runner
  is held to the whole grammar and not only to what a lenient reader passes over.
