"""Collect allowlisted metadata for the public GitHub examples referenced by the audit."""
import json
import re
import subprocess
import sys
from pathlib import Path


def read_api(route):
    raw = subprocess.run(['gh', 'api', 'repos/' + route], stdout=subprocess.PIPE, check=False)
    return json.loads(raw.stdout) if raw.returncode == 0 else {}


def sample(url):
    repo, number, comment = re.fullmatch(
        r'https://github.com/([\w.-]+/[\w.-]+)/pull/(\d+)(?:#issuecomment-(\d+))?', url
    ).groups()
    data = read_api(repo + ('/issues/comments/' + comment if comment else '/pulls/' + number))
    if not data:
        return {'url': url, 'status': 'unavailable'}
    row = {'url': url, 'created': data['created_at'], 'updated': data['updated_at']}
    if comment:
        # Never republish an external comment, attachment, private path or transcript.
        row['observed'] = [tag for tag in [
            'Solution Draft Failed', 'Solution Draft Log', 'AI Work Session Started',
            'session-kill-notice', 'approve', 'workflow', 'OOM', 'memory', 'recovery',
            'linked issue', 'merged', 'completed', 'exit code'
        ] if tag.lower() in data['body'].lower()]
    else:
        row.update(state=data['state'], merged=data['merged_at'], head=data['head']['sha'])
    return row


if __name__ == '__main__':
    refs = Path(sys.argv[1]).read_text().splitlines()
    urls = set(refs) | {url.split('#')[0] for url in refs}
    for url in sorted(urls):
        print(json.dumps(sample(url)), flush=True)
