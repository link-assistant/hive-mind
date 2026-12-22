export const ghVersionCommand = 'gh --version 2>&1 | head -n1';
export const ghStatus = () => ({ command: 'gh', args: ['auth', 'status', '--hostname', 'github.com'] });
export const ghLogin = () => ({ command: 'gh', args: ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web'] });
