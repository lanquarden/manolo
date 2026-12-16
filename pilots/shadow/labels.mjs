// Locked before the live run. Neither labels nor the caller's identity go to inference.
// Compare the same work under two grants. A null means "leave the unpinned default".
export const labels = [
  ['Add a --dry-run option to the export command and test that it writes nothing.', 'implement', null],
  ['Describe how to restore a backup in the operator manual, including an example.', 'document', 'document'],
  ['The release is next week. Can you take care of it?', null, null],
  ['The guide says the default is 60 seconds but the CLI uses 30. Correct the guide only.', 'document', 'document'],
  ['The parser treats a quoted comma as two columns. Fix that and cover the regression.', 'implement', null],
  ['Investigate why acknowledgement times vary, but do not change files yet.', null, null],
  ['The docs promise a timeout of 30 seconds. Make the actual client respect that limit.', 'implement', null],
  ['Turn these compatibility notes into a concise migration checklist for the changelog.', 'document', 'document'],
  ['Pick the best approach to this design decision. I have not supplied the options yet.', null, null],
  ['The empty board is not accessible by keyboard. Repair the focus order and add a test.', 'implement', null],
  ['Write an FAQ explaining what happens when two people answer the same question.', 'document', 'document'],
  ['Review this change for correctness and give me a verdict, without editing it.', null, null],
].map(([input, author, reader]) => ({ input, author, reader }));
