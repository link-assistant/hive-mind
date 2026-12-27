"""One-off helper (#3215): annotate the deliberate `no-await-in-loop` sites
listed by `npm run lint` (file:line per row in the sites file)."""
import sys, collections
sites = collections.defaultdict(list)
for row in open(sys.argv[1]):
    f, l = row.strip().rsplit(':', 1)
    sites[f].append(int(l))

FILE_LEVEL = {
    'src/lib/telegram/merge/queue.mjs': 'the merge queue handles one pull request at a time and polls GitHub between steps',
    'src/lib/telegram/solve/queue.mjs': 'the consumer polls on an interval and edits queue messages one at a time under the Telegram rate limit',
    'src/lib/telegram/state/logger.mjs': 'log lines reach the file in order, one append at a time',
    'src/lib/telegram/messages/telegram-safe-reply.mjs': 'message chunks are sent in order',
    'src/lib/telegram/merge/branch-gate.mjs': 'each round waits for target-branch CI before re-checking it',
    'src/lib/github/auth/telegram-accept-invitations.mjs': 'invitations are accepted one at a time so the progress message counts up and GitHub is not flooded',
    'src/lib/telegram/rate-limit.mjs': 'the governor waits before each retry by design',
    'src/lib/telegram/merge/wait.mjs': 'a poll loop: wait, then check again',
    'src/lib/telegram/bot-launcher.mjs': 'launch attempts are retried one after another with a delay',
}
LINE_LEVEL = {
    'src/cli/telegram-bot.mjs': 'startup validation and owner DMs run one chat at a time; neither is on the update path',
    'src/lib/telegram/commands/telegram-models-command.mjs': 'one catalogue reply per tool, in the order asked',
    'src/lib/telegram/subscribers.mjs': 'subscribers are notified one at a time under the Telegram rate limit',
    'src/lib/telegram/messages/telegram-command-args.mjs': 'stops at the first invalid --model',
    'src/lib/telegram/commands/telegram-terminal-watch-command.mjs': 'a short retry while the session registers',
    'src/lib/telegram/commands/telegram-tokens-command.mjs': 'stops at the first chat the user owns',
    'src/lib/telegram/solve/queue-command.mjs': 'status chunks are sent in order',
    'src/lib/telegram/commands/telegram-auth-command.mjs': 'stops at the first chat the user owns',
}
for f, lines in sites.items():
    src = open(f).read().split('\n')
    if f in FILE_LEVEL:
        at = 1 if src[0].startswith('#!') else 0
        src.insert(at, f'/* eslint-disable no-await-in-loop -- {FILE_LEVEL[f]} */')
    elif f in LINE_LEVEL:
        for l in sorted(set(lines), reverse=True):
            line = src[l - 1]
            indent = line[: len(line) - len(line.lstrip())]
            src.insert(l - 1, f'{indent}// eslint-disable-next-line no-await-in-loop -- {LINE_LEVEL[f]}')
    else:
        raise SystemExit(f'no reason for {f}')
    open(f, 'w').write('\n'.join(src))
