import ts from 'typescript';

const buzz = 'apps/mobile/sources/buzz/';
const chat = 'apps/mobile/sources/app/(app)/beeline/chat/';
const adapters = new Set([
  buzz + 'room-send-list.tsx', buzz + 'transcript-scroll-adapters.ts',
  buzz + 'desktop-transcript-scroll.ts', 'apps/mobile/sources/ui/grammar-chat-keyboard.tsx',
]);
const writers = new Set(['scrollTo', 'scrollToEnd', 'scrollToIndex', 'scrollToOffset']);
// transcript-render-scaling owns these existing calls. Match the rule and line.
const legacy = new Set([
  'desktop-transcript-scroll.ts:118:row measurement loop',
  'desktop-transcript-scroll.ts:263:layout effect without dependencies',
  'room-store.ts:697:layout effect without dependencies',
  'use-web-composer-measurement.ts:26:layout effect without dependencies',
  ...[95, 96, 100].map(line => 'use-transcript-navigation.ts:' + line + ':imperative scroll'),
]);

function property(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
}

export function checkChatScroll(file, source) {
  if (!file.startsWith(buzz) && !file.startsWith(chat)) return [];
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const errors = [];
  const hooks = new Set(['useLayoutEffect']);
  // Resolve collection aliases by lexical binding, including nested scopes.
  let checker;
  function collectionAlias(node, seen = new Set()) {
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node))
      return collectionAlias(node.expression, seen);
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'current')
      return collectionAlias(node.expression, seen);
    if (ts.isCallExpression(node) && ['values', 'entries', 'keys'].includes(property(node.expression)))
      return collectionAlias(node.expression.expression, seen);
    if (!ts.isIdentifier(node)) return false;
    if (node.text === 'rowNodesRef') return true;
    if (!source.includes('rowNodesRef')) return false;
    if (!checker) {
      const options = { noLib: true, noResolve: true };
      const host = ts.createCompilerHost(options);
      host.getSourceFile = name => name === file ? tree : undefined;
      checker = ts.createProgram([file], options, host).getTypeChecker();
    }
    const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
    if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer || seen.has(declaration))
      return false;
    seen.add(declaration);
    return collectionAlias(declaration.initializer, seen);
  }
  function referencesRows(node) {
    return collectionAlias(node) || ts.forEachChild(node, referencesRows);
  }
  function report(node, rule) {
    const line = tree.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    if (!file.startsWith(buzz) || !legacy.has(file.slice(buzz.length) + ':' + line + ':' + rule))
      errors.push('[chat.scroll] ' + file + ':' + line + ' ' + rule);
  }
  function visit(node, measuringRows = false) {
    if (ts.isImportSpecifier(node) && node.propertyName?.text === 'useLayoutEffect') hooks.add(node.name.text);
    if (ts.isForOfStatement(node) || ts.isForInStatement(node)) measuringRows ||= referencesRows(node.expression);
    if (ts.isForStatement(node)) measuringRows ||= [node.initializer, node.condition].some(n => n && referencesRows(n));
    if (ts.isCallExpression(node)) {
      const name = property(node.expression);
      const callee = name ?? node.expression.text;
      if (hooks.has(callee) && (node.arguments.length < 2 || node.arguments[1].getText() === 'undefined'))
        report(node, 'layout effect without dependencies');
      if (writers.has(callee) && !adapters.has(file)) report(node, 'imperative scroll');
      if (name === 'getBoundingClientRect' && measuringRows) report(node, 'row measurement loop');
      if (['forEach', 'map', 'reduce', 'filter', 'find', 'some', 'every'].includes(name))
        measuringRows ||= referencesRows(node.expression);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment && property(node.left) === 'scrollTop' && !adapters.has(file))
      report(node, 'imperative scroll');
    if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator) &&
        property(node.operand) === 'scrollTop' && !adapters.has(file))
      report(node, 'imperative scroll');
    ts.forEachChild(node, child => visit(child, measuringRows));
  }
  visit(tree);
  return errors;
}
