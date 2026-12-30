// The recording Git doubles do not create objects. Simulate a commit with
// exactly the bytes supplied to hash-object and one changed session file.
export function publicationGit(cwd) {
  const sha = 'a'.repeat(40);
  let first;
  return (command, values) => {
    if (command === 'git rev-parse --absolute-git-dir') return { code: 0, stdout: cwd };
    if (command.startsWith('git hash-object ')) return { code: 0, stdout: values[0].map(() => sha).join('\n') };
    if (command.startsWith('git ls-tree ')) {
      first = values[1][0];
      return { code: 0, stdout: values[1].map(file => '100644 blob ' + sha + '\t' + file + '\0').join('') };
    }
    if (command.startsWith('git diff-tree ')) return { code: 0, stdout: first + '\0' };
    return null;
  };
}
