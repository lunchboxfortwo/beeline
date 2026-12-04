// react-native-marked does not export its Parser from the package root, and
// the root import also loads its default views. The transcript only needs the
// Parser with its own renderer, so it imports the module file directly.
declare module 'react-native-marked/dist/module/lib/Parser' {
  import type { Token } from 'marked';
  import type { ReactNode } from 'react';
  import type { ParserOptions } from 'react-native-marked';

  export default class Parser {
    constructor(options: ParserOptions);
    parse(tokens?: Token[]): ReactNode[];
  }
}
