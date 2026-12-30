const stripJsonComments = input => {
  let output = '';
  let inString = false;
  let quote = '';
  let escaped = false;
  for (let index = 0; index < input.length; index++) {
    const char = input[index];
    const next = input[index + 1];
    if (inString) {
      output += char;
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === quote) {
        inString = false;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      inString = true;
      quote = char;
      output += char;
      continue;
    }
    if (char === '/' && next === '/') {
      while (index < input.length && input[index] !== '\n') index++;
      output += '\n';
      continue;
    }
    if (char === '/' && next === '*') {
      index += 2;
      while (index < input.length && !(input[index] === '*' && input[index + 1] === '/')) index++;
      if (index >= input.length) throw new SyntaxError('Unterminated configuration comment');
      output += ' ';
      index++;
      continue;
    }
    output += char;
  }
  return output;
};

const stripTrailingCommas = input => {
  let output = '';
  let inString = false;
  let quote = '';
  let escaped = false;
  for (let index = 0; index < input.length; index++) {
    const char = input[index];
    if (inString) {
      output += char;
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === quote) {
        inString = false;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      inString = true;
      quote = char;
      output += char;
      continue;
    }
    if (char === ',') {
      let lookahead = index + 1;
      while (/\s/.test(input[lookahead] || '')) lookahead++;
      if (input[lookahead] === '}' || input[lookahead] === ']') continue;
    }
    output += char;
  }
  return output;
};

export const parseJsonWithComments = content => JSON.parse(stripTrailingCommas(stripJsonComments(content)));

// All callers merge or traverse the result. Reject invalid input before
// replacing an operator's settings or descending recursively through them.
export const parseConfigContent = (content, { allowComments = true } = {}) => {
  if (content == null || content === '') return {};
  try {
    const config = allowComments ? parseJsonWithComments(content) : JSON.parse(content);
    if (config && typeof config === 'object' && !Array.isArray(config)) {
      function validateDepth(value, depth) {
        if (!value || typeof value !== 'object') return;
        if (depth > 64) throw new Error('Excessive nesting');
        for (const child of Object.values(value)) validateDepth(child, depth + 1);
      }
      validateDepth(config, 0);
      return config;
    }
  } catch {
    // Syntax errors may include input fragments and credentials.
  }
  throw new Error('Invalid configuration. Expected a JSON object with at most 64 nested levels.');
};
