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

const isTypeScope = (node) =>
  ts.isSourceFile(node) ||
  ts.isModuleBlock(node) ||
  ts.isBlock(node) ||
  ts.isCaseBlock(node);

function scopeStatements(node) {
  if (ts.isCaseBlock(node)) return node.clauses.flatMap((clause) => [...clause.statements]);
  return node.statements;
}

function buildScopeTypeDecls(sourceFile) {
  const scopeDecls = new Map();
  function indexScope(node) {
    if (isTypeScope(node)) {
      const decls = new Map();
      for (const stmt of scopeStatements(node)) {
        if (ts.isInterfaceDeclaration(stmt)) {
          const entry = decls.get(stmt.name.text) ?? { interfaces: [], typeAlias: null };
          entry.interfaces.push(stmt);
          decls.set(stmt.name.text, entry);
        } else if (ts.isTypeAliasDeclaration(stmt)) {
          const entry = decls.get(stmt.name.text) ?? { interfaces: [], typeAlias: null };
          entry.typeAlias = stmt;
          decls.set(stmt.name.text, entry);
        }
      }
      if (decls.size > 0) scopeDecls.set(node, decls);
    }
    ts.forEachChild(node, indexScope);
  }
  indexScope(sourceFile);
  return scopeDecls;
}

function resolveTypeInScope(name, anchorNode, scopeDecls) {
  for (let current = anchorNode; current; current = current.parent) {
    if (current.typeParameters?.some((tp) => tp.name.text === name)) return null;
    if (isTypeScope(current)) {
      const found = scopeDecls.get(current)?.get(name);
      if (found) return found;
    }
  }
  return null;
}

function collectNamedTypeProperties(name, typeArgs, anchorNode, scopeDecls, visited) {
  const props = new Set();
  const resolved = resolveTypeInScope(name, anchorNode, scopeDecls);
  if (resolved) {
    for (const iface of resolved.interfaces) {
      if (visited.has(iface)) continue;
      const nextVisited = new Set(visited);
      nextVisited.add(iface);
      collectTypeMembers(iface.members, props);
      for (const clause of iface.heritageClauses ?? []) {
        for (const expr of clause.types) {
          if (ts.isIdentifier(expr.expression)) {
            const inherited = collectNamedTypeProperties(
              expr.expression.text,
              expr.typeArguments,
              expr,
              scopeDecls,
              nextVisited,
            );
            for (const prop of inherited) props.add(prop);
          }
        }
      }
    }
    if (resolved.typeAlias && !visited.has(resolved.typeAlias)) {
      const nextVisited = new Set(visited);
      nextVisited.add(resolved.typeAlias);
      for (const prop of collectTypeProperties(resolved.typeAlias.type, scopeDecls, nextVisited)) {
        props.add(prop);
      }
    }
    return props;
  }
  if (
    (name === 'Readonly' || name === 'Partial' || name === 'Required') &&
    typeArgs?.length === 1
  ) {
    return collectTypeProperties(typeArgs[0], scopeDecls, visited);
  }
  if (name === 'Pick' && typeArgs?.length === 2) {
    const keys = collectLiteralKeys(typeArgs[1]);
    return keys.size > 0 ? keys : collectTypeProperties(typeArgs[0], scopeDecls, visited);
  }
  if (name === 'Omit' && typeArgs?.length === 2) {
    const baseProps = collectTypeProperties(typeArgs[0], scopeDecls, visited);
    for (const key of collectLiteralKeys(typeArgs[1])) baseProps.delete(key);
    return baseProps;
  }
  return props;
}

function collectTypeProperties(typeNode, scopeDecls, visited = new Set()) {
  const props = new Set();
  if (!typeNode) return props;
  if (ts.isParenthesizedTypeNode(typeNode)) {
    return collectTypeProperties(typeNode.type, scopeDecls, visited);
  }
  if (ts.isTypeLiteralNode(typeNode)) {
    collectTypeMembers(typeNode.members, props);
    return props;
  }
  if (ts.isIntersectionTypeNode(typeNode)) {
    for (const part of typeNode.types) {
      for (const prop of collectTypeProperties(part, scopeDecls, visited)) props.add(prop);
    }
    return props;
  }
  if (ts.isUnionTypeNode(typeNode)) {
    let widest = new Set();
    for (const branch of typeNode.types) {
      const branchProps = collectTypeProperties(branch, scopeDecls, visited);
      if (branchProps.size > widest.size) widest = branchProps;
    }
    return widest;
  }
  if (!ts.isTypeReferenceNode(typeNode) || !ts.isIdentifier(typeNode.typeName)) return props;
  return collectNamedTypeProperties(
    typeNode.typeName.text,
    typeNode.typeArguments,
    typeNode,
    scopeDecls,
    visited,
  );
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

  const scopeDecls = buildScopeTypeDecls(sourceFile);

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
        if (param.type) recordInputProps(collectTypeProperties(param.type, scopeDecls).size, node);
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
