import { StreamLanguage } from '@codemirror/language';
import { tags } from '@lezer/highlight';

const declarations = new Set('fn let var const override struct alias const_assert enable requires diagnostic'.split(' '));
const control = new Set('if else switch case default for while loop continuing break continue return discard'.split(' '));
const modules = new Set('import as package super self'.split(' '));
const types = /^(?:bool|[iuf]32|f16|vec[234][fiuh]?|mat[234]x[234][fh]?|array|binding_array|atomic|ptr|sampler(?:_comparison)?|texture_\w+)$/;
const number = /^(?:0x(?:[\da-f]+\.?[\da-f]*|\.[\da-f]+)(?:p[+-]?\d+)?|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)[fhiu]?/i;

// Lexical highlighting only. The Rust WESL parser remains authoritative on save.
export const weslLanguage = StreamLanguage.define<{ commentDepth: number }>({
  name: 'wesl',
  startState: () => ({ commentDepth: 0 }),
  languageData: { commentTokens: { line: '//', block: { open: '/*', close: '*/' } } },
  tokenTable: { callable: tags.function(tags.variableName) },
  token(stream, state) {
    if (!state.commentDepth && stream.eatSpace()) return null;
    if (!state.commentDepth && stream.match('//')) {
      stream.skipToEnd();
      return 'lineComment';
    }
    // WGSL block comments may nest, including across lines.
    if (state.commentDepth || stream.match('/*', false)) {
      while (!stream.eol()) {
        if (stream.match('/*')) state.commentDepth++;
        else if (stream.match('*/')) {
          if (--state.commentDepth === 0) break;
        } else stream.next();
      }
      return 'blockComment';
    }
    if (stream.match(/^@\w+/)) return 'moduleKeyword';
    if (stream.match(number)) return 'number';
    if (stream.match(/^[A-Za-z_]\w*/)) {
      const word = stream.current();
      if (modules.has(word)) return 'moduleKeyword';
      if (declarations.has(word)) return 'keyword';
      if (control.has(word)) return 'controlKeyword';
      if (word === 'true' || word === 'false') return 'bool';
      if (types.test(word) || /^[A-Z][a-z]/.test(word)) return 'typeName';
      if (stream.match(/^\s*\(/, false)) return 'callable';
      return 'variableName';
    }
    return stream.eat(/[{}()[\],.;:]/) ? 'punctuation' : (stream.next(), 'operator');
  },
});
