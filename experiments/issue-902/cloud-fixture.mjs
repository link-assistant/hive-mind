import process from 'node:process';
import { URL } from 'node:url';
// Network-free API replies for the adapter subprocess in solve/hive fixtures.
import { appendFileSync } from 'node:fs';
if (process.env.SOLVE_FIXTURE_COMMANDS) {
  const record = message => appendFileSync(process.env.SOLVE_FIXTURE_COMMANDS, message + '\n');
  globalThis.fetch = async (input, init) => {
    const { hostname, pathname } = new URL(input);
    record(`${init.method === 'GET' ? 'READ' : 'WRITE'} ${hostname} ${pathname}`);
    const gl = hostname === 'gitlab.com';
    const project = gl ? 'fixture/group/repo' : 'fixture/repo';
    const path = gl ? '/api/v4/projects/' + encodeURIComponent(project) : '/2.0/repositories/' + project;
    const url = `https://${gl ? 'gitlab.com' : 'bitbucket.org'}/${project}`;
    const json = data => new globalThis.Response(JSON.stringify(data));
    if (pathname.endsWith('/user')) return json({ username: 'fixture', nickname: 'fixture' });
    if (pathname === path) return json(gl ? { id: 123, path_with_namespace: project, default_branch: 'main', visibility: 'public' } : { full_name: project, mainbranch: { name: 'main' } });
    if (!pathname.startsWith(path + '/')) throw new Error('Unexpected request');
    const suffix = pathname.slice(path.length);
    const issue = gl ? { iid: 16, id: 200, title: 'Test issue', description: 'Reproduce this', state: 'opened', web_url: url + '/-/issues/16' } : { id: 16, title: 'Test issue', content: { raw: 'Reproduce this' }, state: 'new' };
    const pull = gl ? { iid: 17, id: 201, title: 'Test merge', description: 'Closes #16', state: 'opened', source_branch: 'issue-16-abcd1234', target_branch: 'main', web_url: url + '/-/merge_requests/17' } : { id: 17, title: 'Test PR', description: 'Closes #16', state: 'OPEN', source: { branch: { name: 'issue-16-abcd1234' }, repository: { full_name: project } }, destination: { branch: { name: 'main' } } };
    if (suffix === '/issues/16') return json(issue);
    if (suffix === (gl ? '/merge_requests/17' : '/pullrequests/17')) return json(pull);
    if (suffix.includes('/branches/')) return json({ name: 'main', commit: { id: 'abc' }, target: { hash: 'abc' } });
    if (suffix.includes('/files/') || suffix.startsWith('/src/')) return new globalThis.Response('', { status: 404 });
    const rows = suffix === '/issues' ? [issue] : ['/merge_requests', '/pullrequests'].includes(suffix) ? [pull] : [];
    return json(gl ? rows : { values: rows });
  };
}
