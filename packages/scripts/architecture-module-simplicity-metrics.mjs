import ts from 'typescript';

const HOOK_STATE_NAMES = new Set(['useState', 'useReducer', 'useEffect', 'useLayoutEffect']);

const fileLineCount = (source) =>
  source === '' ? 0 : source.split('\n').length - Number(source.endsWith('\n'));

const scriptKindFor = (file) =>
  /\.tsx$/i.test(file)
    ? ts.ScriptKind.TSX
    : /\.jsx$/i.test(file)
      ? ts.ScriptKind.JSX
      : /\.[cm]?js$/i.test(file)
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;

const propNameText = (name) =>
  name &&
  (ts.isIdentifier(name) ||
    ts.isPrivateIdentifier(name) ||
    ts.isStringLiteralLike(name) ||
    ts.isNumericLiteral(name))
    ? name.text
    : null;

const isFunctionLikeImpl = (node) =>
  ts.isFunctionDeclaration(node) ||
  ts.isFunctionExpression(node) ||
  ts.isArrowFunction(node) ||
  ts.isMethodDeclaration(node) ||
  ts.isConstructorDeclaration(node);

function describeFunction(node, sourceFile) {
  const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  if (ts.isConstructorDeclaration(node)) return `constructor at line ${line}`;
  const ownName = propNameText(node.name);
  if (ownName) return `${ownName} at line ${line}`;
  const parent = node.parent;
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
    return `${parent.name.text} at line ${line}`;
  }
  if (parent && ts.isPropertyAssignment(parent)) {
    const prop = propNameText(parent.name);
    if (prop) return `${prop} at line ${line}`;
  }
  return `function at line ${line}`;
}

function collectLiteralKeys(typeNode) {
  const keys = new Set();
  if (!typeNode) return keys;
  if (ts.isParenthesizedTypeNode(typeNode)) return collectLiteralKeys(typeNode.type);
  if (
    ts.isLiteralTypeNode(typeNode) &&
    (ts.isStringLiteralLike(typeNode.literal) || ts.isNumericLiteral(typeNode.literal))
  ) {
    keys.add(typeNode.literal.text);
  } else if (ts.isUnionTypeNode(typeNode)) {
    for (const member of typeNode.types) {
      for (const key of collectLiteralKeys(member)) keys.add(key);
    }
  }
  return keys;
}

function collectTypeMembers(members, out) {
  let anon = 0;
  for (const member of members) {
    if (ts.isPropertySignature(member) || ts.isMethodSignature(member)) {
      out.add(propNameText(member.name) ?? `__anon_${anon++}`);
    }
  }
}

function collectTypeProperties(typeNode, typeDecls, visited = new Set()) {
  const props = new Set();
  if (!typeNode) return props;
  if (ts.isParenthesizedTypeNode(typeNode)) {
    return collectTypeProperties(typeNode.type, typeDecls, visited);
  }
  if (ts.isTypeLiteralNode(typeNode)) {
    collectTypeMembers(typeNode.members, props);
    return props;
  }
  if (ts.isIntersectionTypeNode(typeNode)) {
    for (const part of typeNode.types) {
      for (const prop of collectTypeProperties(part, typeDecls, visited)) props.add(prop);
    }
    return props;
  }
  if (ts.isUnionTypeNode(typeNode)) {
    let widest = new Set();
    for (const branch of typeNode.types) {
      const branchProps = collectTypeProperties(branch, typeDecls, visited);
      if (branchProps.size > widest.size) widest = branchProps;
    }
    return widest;
  }
  if (!ts.isTypeReferenceNode(typeNode) || !ts.isIdentifier(typeNode.typeName)) return props;

  const name = typeNode.typeName.text;
  if (
    (name === 'Readonly' || name === 'Partial' || name === 'Required') &&
    typeNode.typeArguments?.length === 1
  ) {
    return collectTypeProperties(typeNode.typeArguments[0], typeDecls, visited);
  }
  if (name === 'Pick' && typeNode.typeArguments?.length === 2) {
    const keys = collectLiteralKeys(typeNode.typeArguments[1]);
    return keys.size > 0
      ? keys
      : collectTypeProperties(typeNode.typeArguments[0], typeDecls, visited);
  }
  if (name === 'Omit' && typeNode.typeArguments?.length === 2) {
    const baseProps = collectTypeProperties(typeNode.typeArguments[0], typeDecls, visited);
    for (const key of collectLiteralKeys(typeNode.typeArguments[1])) baseProps.delete(key);
    return baseProps;
  }
  if (visited.has(name)) return props;

  const nextVisited = new Set(visited);
  nextVisited.add(name);
  for (const iface of typeDecls.interfaces.get(name) ?? []) {
    collectTypeMembers(iface.members, props);
    for (const clause of iface.heritageClauses ?? []) {
      for (const expr of clause.types) {
        if (ts.isIdentifier(expr.expression)) {
          const ref = ts.factory.createTypeReferenceNode(expr.expression, expr.typeArguments);
          for (const prop of collectTypeProperties(ref, typeDecls, nextVisited)) props.add(prop);
        }
      }
    }
  }
  const alias = typeDecls.typeAliases.get(name);
  if (alias) {
    for (const prop of collectTypeProperties(alias.type, typeDecls, nextVisited)) props.add(prop);
  }
  return props;
}

function unwrapExpression(expr) {
  let current = expr;
  while (current) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isNonNullExpression(current)
    ) {
      current = current.expression;
    } else if (
      ts.isBinaryExpression(current) &&
      (current.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        current.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      current = current.left;
    } else {
      break;
    }
  }
  return current;
}

function collectBoundNames(bindingName, out = new Set()) {
  if (ts.isIdentifier(bindingName)) out.add(bindingName.text);
  else if (ts.isObjectBindingPattern(bindingName) || ts.isArrayBindingPattern(bindingName)) {
    for (const el of bindingName.elements) {
      if (ts.isBindingElement(el)) collectBoundNames(el.name, out);
    }
  }
  return out;
}

function countBodyParamAccesses(fnBody, paramName) {
  const accessed = new Set();

  function recordDestructuring(decl) {
    if (!ts.isObjectBindingPattern(decl.name) || !decl.initializer) return;
    const init = unwrapExpression(decl.initializer);
    if (!init || !ts.isIdentifier(init) || init.text !== paramName) return;
    for (const el of decl.name.elements) {
      if (el.dotDotDotToken) continue;
      const key = el.propertyName
        ? propNameText(el.propertyName)
        : ts.isIdentifier(el.name)
          ? el.name.text
          : null;
      if (key) accessed.add(key);
    }
  }

  function walk(node) {
    if (
      isFunctionLikeImpl(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)
    ) {
      const inner = new Set();
      for (const param of node.parameters) collectBoundNames(param.name, inner);
      if (inner.has(paramName)) return;
    }
    if (ts.isCatchClause(node) && node.variableDeclaration) {
      if (collectBoundNames(node.variableDeclaration.name).has(paramName)) return;
    }
    if (ts.isBlock(node)) {
      for (const stmt of node.statements) {
        if (ts.isVariableStatement(stmt)) {
          let shadowed = false;
          for (const decl of stmt.declarationList.declarations) {
            recordDestructuring(decl);
            if (decl.initializer) walk(decl.initializer);
            if (collectBoundNames(decl.name).has(paramName)) shadowed = true;
          }
          if (shadowed) return;
          continue;
        }
        walk(stmt);
      }
      return;
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === paramName
    ) {
      accessed.add(node.name.text);
    }
    if (
      ts.isElementAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === paramName &&
      ts.isStringLiteralLike(node.argumentExpression)
    ) {
      accessed.add(node.argumentExpression.text);
    }
    if (ts.isVariableDeclaration(node)) recordDestructuring(node);
    ts.forEachChild(node, walk);
  }

  walk(fnBody);
  return accessed.size;
}

/** Measure line count, statements, crammed sibling lines, hook state calls, and max input props. */
export function measureModuleSimplicity(file, source) {
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file));
  const lines = fileLineCount(source);
  let statements = 0;
  let hookStateCalls = 0;
  let inputProps = 0;
  let maxInputTarget = '';
  const crammedSet = new Set();

  const typeDecls = { interfaces: new Map(), typeAliases: new Map() };
  function collectTypeDecls(node) {
    if (ts.isInterfaceDeclaration(node)) {
      const existing = typeDecls.interfaces.get(node.name.text) ?? [];
      existing.push(node);
      typeDecls.interfaces.set(node.name.text, existing);
    } else if (ts.isTypeAliasDeclaration(node)) {
      typeDecls.typeAliases.set(node.name.text, node);
    }
    ts.forEachChild(node, collectTypeDecls);
  }
  collectTypeDecls(sourceFile);

  function recordInputProps(count, fnNode) {
    if (count > inputProps) {
      inputProps = count;
      maxInputTarget = describeFunction(fnNode, sourceFile);
    }
  }

  function visit(node) {
    if (ts.isStatement(node) && !ts.isBlock(node) && !ts.isEmptyStatement(node)) statements++;
    if (
      ts.isSourceFile(node) ||
      ts.isBlock(node) ||
      ts.isCaseClause(node) ||
      ts.isDefaultClause(node)
    ) {
      const nonEmpty = node.statements.filter((stmt) => !ts.isEmptyStatement(stmt));
      for (let i = 1; i < nonEmpty.length; i++) {
        const prevEnd = sourceFile.getLineAndCharacterOfPosition(nonEmpty[i - 1].getEnd()).line;
        const currStart = sourceFile.getLineAndCharacterOfPosition(nonEmpty[i].getStart(sourceFile)).line;
        if (currStart <= prevEnd) crammedSet.add(currStart + 1);
      }
    }
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const isDirectHook = ts.isIdentifier(expr) && HOOK_STATE_NAMES.has(expr.text);
      const isReactHook =
        ts.isPropertyAccessExpression(expr) &&
        ts.isIdentifier(expr.expression) &&
        expr.expression.text === 'React' &&
        HOOK_STATE_NAMES.has(expr.name.text);
      if (isDirectHook || isReactHook) hookStateCalls++;
    }
    if (isFunctionLikeImpl(node)) {
      const params = node.parameters.filter(
        (param) => !(ts.isIdentifier(param.name) && param.name.text === 'this'),
      );
      recordInputProps(params.length, node);
      for (const param of params) {
        if (ts.isObjectBindingPattern(param.name)) recordInputProps(param.name.elements.length, node);
        if (param.type) recordInputProps(collectTypeProperties(param.type, typeDecls).size, node);
        if (ts.isIdentifier(param.name) && node.body) {
          recordInputProps(countBodyParamAccesses(node.body, param.name.text), node);
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  const crammedLineNumbers = [...crammedSet].sort((a, b) => a - b);
  return {
    lines,
    statements,
    crammedLines: crammedLineNumbers.length,
    crammedLineNumbers,
    hookStateCalls,
    inputProps,
    maxInputTarget,
  };
}
