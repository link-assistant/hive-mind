/**
 * GitHub Actions filter patterns (`branches`, `branches-ignore`, `tags`,
 * `paths`, `paths-ignore`), converted to regular expressions.
 *
 * The syntax is GitHub's own, not minimatch / picomatch:
 *
 *  - `*`  any characters except `/`
 *  - `**` any characters, `/` included; `**` followed by `/` may also match
 *         nothing, so the pattern for `migrate-*.sql` in any directory
 *         matches `migrate-1.sql` at the root too
 *  - `?`  zero or one of the preceding character
 *  - `+`  one or more of the preceding character
 *  - `[]` one character of the listed characters or ranges
 *  - `!`  at the start of a pattern negates it; patterns are evaluated in
 *         order and the last matching pattern wins
 *  - `\`  escapes the next character
 *
 * https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#filter-pattern-cheat-sheet
 * The conversion follows nektos/act (pkg/workflowpattern), which implements
 * the same cheat sheet.
 */

const REGEX_SPECIAL = new Set(['.', '^', '$', '|', '(', ')', '{', '}', '/']);

/**
 * Convert one GitHub filter pattern (without a leading `!`) to an anchored RegExp.
 *
 * @param {string} pattern
 * @returns {RegExp}
 */
export const filterPatternToRegExp = pattern => {
  const text = String(pattern ?? '');
  let out = '';
  let inClass = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (inClass) {
      if (char === ']') inClass = false;
      out += char === '\\' ? '\\\\' : char;
      continue;
    }
    if (char === '\\') {
      const next = text[index + 1];
      if (next !== undefined) {
        out += next.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
        index++;
      } else {
        out += '\\\\';
      }
      continue;
    }
    if (char === '*') {
      if (text[index + 1] === '*') {
        // `**/` may match nothing at all: `**/a` matches `a` and `x/y/a`.
        if (text[index + 2] === '/') {
          out += '(?:.*/)?';
          index += 2;
        } else {
          out += '.*';
          index += 1;
        }
      } else {
        out += '[^/]*';
      }
      continue;
    }
    if (char === '?' || char === '+') {
      // GitHub: a quantifier of the preceding character. A pattern that starts
      // with one has nothing to quantify, so it is taken literally.
      out += out.length === 0 ? `\\${char}` : char;
      continue;
    }
    if (char === '[') {
      inClass = true;
      out += char;
      continue;
    }
    out += REGEX_SPECIAL.has(char) ? `\\${char}` : char;
  }
  if (inClass) out = out.replace(/\[([^[]*)$/, '\\[$1');
  try {
    // Git permits newlines in path components. A globstar also spans them.
    return new RegExp(`^${out}$`, 's');
  } catch {
    // An invalid class or quantifier: match the pattern literally rather than fail.
    return new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$`);
  }
};

const compile = patterns =>
  (Array.isArray(patterns) ? patterns : patterns == null ? [] : [patterns])
    .map(raw => String(raw ?? ''))
    .filter(Boolean)
    .map(raw => (raw.startsWith('!') ? { negated: true, regex: filterPatternToRegExp(raw.slice(1)) } : { negated: false, regex: filterPatternToRegExp(raw) }));

/**
 * Does `value` match the pattern list? Patterns are applied in order and the
 * last matching one wins: a match of `!pattern` excludes the value again.
 *
 * @param {string} value - a branch name or a file path
 * @param {string|string[]} patterns
 * @returns {boolean}
 */
export const matchesFilterPatterns = (value, patterns) => {
  let matched = false;
  for (const { negated, regex } of compile(patterns)) {
    if (regex.test(String(value ?? ''))) matched = !negated;
  }
  return matched;
};

/**
 * `paths`: the workflow runs when at least one changed file is matched.
 * `paths-ignore`: the workflow is skipped only when every changed file is matched.
 *
 * @param {string[]} files - changed files
 * @param {{ paths?: string[], pathsIgnore?: string[] }} filters
 * @returns {boolean} true when the path filters let the workflow run
 */
export const pathFiltersAllow = (files, { paths, pathsIgnore } = {}) => {
  const list = Array.isArray(files) ? files : [];
  if (paths != null) return list.some(file => matchesFilterPatterns(file, paths));
  if (pathsIgnore != null) return list.length === 0 ? true : !list.every(file => matchesFilterPatterns(file, pathsIgnore));
  return true;
};

/**
 * `branches` / `branches-ignore` (and `tags` / `tags-ignore`) for one ref name.
 *
 * @param {string} ref - branch name without `refs/heads/`
 * @param {{ include?: string[], ignore?: string[] }} filters
 * @returns {boolean}
 */
export const refFiltersAllow = (ref, { include, ignore } = {}) => {
  if (include != null) return matchesFilterPatterns(ref, include);
  if (ignore != null) return !matchesFilterPatterns(ref, ignore);
  return true;
};

export default { filterPatternToRegExp, matchesFilterPatterns, pathFiltersAllow, refFiltersAllow };
