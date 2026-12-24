# Ordinary answer Markdown and inline citations v1

Applies only to ordinary automatic Q&A. Jev A–E routing, retrieval planning,
three-source reads, source scope, accounting, independent tools and research
execution keep their existing contracts.

The answer model emits natural Markdown. It is not asked to return a JSON envelope
or classify paragraphs. An explicit `{{cite:S156}}` token requests a citation at
that position. `S156` must refer to this answer's actual authorized request catalog.
The application never guesses intent, evidence support or a source from prose.
Uncited Markdown remains available; rendering success does not certify facts. A factual answer with no active source binding receives one explicit evidence-gap notice. A hybrid answer with no active binding receives a neutral notice that no checkable material citation was supplied; this does not classify general advice as an unsupported factual claim. The application does not infer semantic support from prose.

- `answerFormat: "markdown-citations-v1"` identifies new bodies in message deltas,
  durable turn metadata and session DTOs. It is never inferred from body contents.
- Accepted blocks are saved as original Markdown, including valid tokens. A
  top-level Markdown block (paragraph, heading, list, quote or table) containing
  an unknown active `{{cite:ID}}` or bare `[S999]` is withheld and replaced with
  one explicit evidence gap. No bytes or bindings from that rejected block enter
  message deltas, formal message storage or event replay. Each attachment has
  its request-local `citationSourceId` plus the existing validated target, parse
  version and position. No new database table or migration is required.
- Number only usable, explicit prose tokens in document order. Repeated sources
  reuse a number, and each occurrence remains actionable. Other accepted blocks
  remain available. Old, unavailable stored bindings still show `引用不可用`
  without a link; this display fallback does not authorize new invented IDs.
- The Markdown AST protects fenced/indented/inline code, links and HTML syntax.
  Paired dollar or LaTeX math delimiters protect formula contents. Literal brackets,
  Valid bare `[S156]` is literal rather than an actionable citation. Unknown bare
  `[S999]` in prose is an invalid source request. Put source-syntax examples in
  code, math, escaped text or real links such as `[S999](https://example.org/)`.
  Markdown links, escaped/entity-generated tokens and JSON code examples do not
  become citation protocols. Existing safe URL, image and HTML rendering
  policies continue to apply.
- Streaming withholds the unfinished top-level Markdown block, rather than
  exposing prose before a trailing source request can be checked. Blocks with
  unresolved reference-link syntax wait for the full document so later link
  definitions cannot cause a false source rejection. Bindings precede text.
  Truncated output keeps checked blocks as a failed draft, never a completed
  message. The last draft block is checked before release. The renderer numbers from the accumulated answer,
  never from event sequence, a session-wide registry or the current retrieval set.
- Live source validation, final authorization, selected scope, original version,
  revocation and original-position checks remain required. Redacted content cannot
  expose an actionable inline citation. Failed, cancelled and pending billing
  states are preserved. Format repair never triggers another model request.
- Old messages without this explicit format use the existing paragraph/history
  reader. Arbitrary JSON or fenced JSON in a new answer is ordinary content; it is
  not decoded as the old paragraph protocol.

Permanent offline tests: `test_ordinary_markdown_answers.py`, updated policy/context
fixtures and `workbench-inline-citations.test.tsx`. New-protocol synthetic replies
are labeled as fixtures. Private retained-case replays and browser evidence belong
in the task's private QA directory, never in public assets. P3/M2 use unchanged
historical candidates; M4 remains the original fenced JSON. Historical successful
messages use their original stored body, paragraph boundaries and attachments.
