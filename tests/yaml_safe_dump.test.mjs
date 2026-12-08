import test from "node:test";
import assert from "node:assert/strict";

import { parseYaml } from "../harness/yaml.mjs";

// Fixture emitted by PyYAML safe_dump (width=40): sequence at same indent as key,
// first key of a sequence item with same-indent sequence, folded plain/single/double-quoted scalars.
const FIXTURE = `items:
- name: a
  tags:
  - x
  - y
  long: word word word word word word word
    word word word word word word word word
    word word word word word word word word
    word word word word word word word end
q: "it's a long text it's a long text it's\\
  \\ a long text it's a long text it's a long\\
  \\ text it's a long text \\n\\nnext paragraph\\
  \\ here with more words to wrap around the\\
  \\ width limit ok"
dq: "say \\"hi\\" say \\"hi\\" say \\"hi\\" say\\
  \\ \\"hi\\" say \\"hi\\" say \\"hi\\" say \\"hi\\"\\
  \\ say \\"hi\\" say \\"hi\\" say \\"hi\\" say \\"\\
  hi\\" say \\"hi\\" \\ttab"
k:
  seq:
  - p
  - q
`;

test("parseYaml reads PyYAML safe_dump output (same-indent sequences, folded scalars)", () => {
  assert.deepEqual(parseYaml(FIXTURE), {
    items: [
      {
        name: "a",
        tags: ["x", "y"],
        long: "word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word end",
      },
    ],
    q: "it's a long text it's a long text it's a long text it's a long text it's a long text it's a long text \n\nnext paragraph here with more words to wrap around the width limit ok",
    dq: 'say "hi" say "hi" say "hi" say "hi" say "hi" say "hi" say "hi" say "hi" say "hi" say "hi" say "hi" say "hi" \ttab',
    k: { seq: ["p", "q"] },
  });
});
