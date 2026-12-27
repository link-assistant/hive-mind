/* global console */
// Check that extractFrameText reads the text of the real bidirectional frames (PR #4083 feedback).
import { utils } from '../src/lib/github/comments/bidirectional-interactive.mjs';
const { formatFeedbackForClaude, buildInitialUserFrame } = utils;
import { extractFrameText, formatPromptLogBlock } from '../src/lib/logging/prompt-log.mjs';

for (const frame of [formatFeedbackForClaude('Line one\nLine two', { kind: 'metadata' }), buildInitialUserFrame('Initial\nprompt')]) {
  console.log(frame);
  console.log(formatPromptLogBlock({ tool: 'Claude', kind: 'live', text: extractFrameText(frame), delivery: 'a stream-json frame on Claude stdin' }));
}
