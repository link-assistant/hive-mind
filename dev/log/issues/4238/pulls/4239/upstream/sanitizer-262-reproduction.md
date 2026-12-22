While auditing CI in Hive Mind #4238, the development-log finalizer modified ten already committed evidence files, including one gzip archive. It then rejected publication on an unrelated diagnostic file. The runner rolled back its own session output, leaving the ten evidence files modified. [Runner trace](https://github.com/link-assistant/hive-mind/pull/4239#issuecomment-7469878874)

The pinned sanitizer 1.0.0 also reproduces these two text false positives independently of the finalizer. The input below contains only synthetic public test data.

```js
import { createHash } from 'node:crypto';
import { createSyncSanitizer } from '@link-foundation/sensitive-data-sanitizer/credentials';

const sanitizer = createSyncSanitizer();
const digest = createHash('sha256').update('public CI artifact fixture').digest('hex');
for (const line of [
  'PASS: all 16 native flag controls reported zero warnings or failures.',
  'RESULT: all 16 native flag controls reported zero warnings or failures.',
  JSON.stringify({ binarySha256: digest }),
  'pass: synthetic-value-for-control',
]) {
  console.log(sanitizer.sanitize(line).findings.map(({ rule }) => rule));
}
```

The results are `['context']`, `[]`, `['quoted-entropy']`, and `['context']`, respectively. The expected credential finding is the fourth one. `RESULT` is a workaround for fixture authors. The caller can also preserve existing audit artifacts by scanning only the sanitized UTF-8 session files it is about to publish. Hive Mind exercises that workaround with real Git and gzip in [PR #4239](https://github.com/link-assistant/hive-mind/pull/4239).

A classifier repair could distinguish uppercase test-status prose from credential assignment syntax, and recognize validated digest lengths and alphabets in a narrow set of checksum metadata fields. Please keep explicit credential key precedence and add the paired positive and negative controls above so ordinary password assignments keep their protection. Binary handling belongs at the caller boundary.
