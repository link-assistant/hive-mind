# Successful session with a child OOM

See the [case study and verification matrix](../../../4261/pulls/4352/README.md) and [incident timeline](../../../4261/pulls/4352/events.tsv).

Run `node experiments/issue-4347/render.mjs /path/to/63d931236 > comparison.html` with dependencies available to both trees. The script checks real Telegram formatter output before and after the patch and omits machine-specific samples. The browser comparison below shows excerpts, using the same successful open-PR fixture on both sides.

![Telegram completion excerpts before and after](comparison.png)
