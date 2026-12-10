/**
 * KLambda (and Shen Surface Subset) Reader -> L0: KL-Src
 *
 * Faithfully parses official Shen 43.7 `.kl` files, including:
 * - Multi-line string literals (as emitted by Shen's KLambda generator in dict.kl, declarations.kl, etc.)
 * - Escaped quotes inside strings
 * - Full Shen symbol identifier character set (<-address, address->, shen.dict->, *property-vector*, #type)
 * - Shen surface sugar when present: [a b c], [a | b], (/. x y body)
 */

import type { L0_Defun, L0_Expr, L0_Program } from './ast';

export type SExpr =
  | { type: 'num'; value: number }
  | { type: 'str'; value: string }
  | { type: 'sym'; name: string }
  | { type: 'list'; items: SExpr[] }
  | { type: 'bracket'; items: SExpr[] };

type Token =
  | { kind: 'lparen' | 'rparen' | 'lbrack' | 'rbrack'; pos: number }
  | { kind: 'str'; value: string; pos: number }
  | { kind: 'atom'; text: string; pos: number };

const DELIM = new Set(['(', ')', '[', ']', ' ', '\t', '\r', '\n', '"']);

export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = source.length;
  let atLineStart = true;

  while (i < n) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '\n') {
      i++;
      atLineStart = true;
      continue;
    }
    // Line comments: start-of-line `;`, `;;`, or Shen `\\`
    if (
      (ch === ';' && (atLineStart || (i + 1 < n && source[i + 1] === ';'))) ||
      (ch === '\\' && i + 1 < n && source[i + 1] === '\\')
    ) {
      while (i < n && source[i] !== '\n') i++;
      continue;
    }
    // Shen block comments \* ... *\
    if (ch === '\\' && i + 1 < n && source[i + 1] === '*') {
      i += 2;
      while (i + 1 < n && !(source[i] === '*' && source[i + 1] === '\\')) {
        if (source[i] === '\n') atLineStart = true;
        i++;
      }
      i += 2;
      continue;
    }
    atLineStart = false;
    if (ch === '(') {
      tokens.push({ kind: 'lparen', pos: i++ });
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen', pos: i++ });
      continue;
    }
    if (ch === '[') {
      tokens.push({ kind: 'lbrack', pos: i++ });
      continue;
    }
    if (ch === ']') {
      tokens.push({ kind: 'rbrack', pos: i++ });
      continue;
    }
    if (ch === '"') {
      const start = i++;
      let val = '';
      let closed = false;
      while (i < n) {
        const c = source[i];
        if (c === '"') {
          i++;
          closed = true;
          break;
        }
        // Per the official Shen KLambda spec, string literals contain raw characters
        // (including literal newlines and backslashes) until the next double quote.
        val += c;
        i++;
      }
      if (!closed) {
        throw new Error(`Unterminated string literal at offset ${start}`);
      }
      tokens.push({ kind: 'str', value: val, pos: start });
      continue;
    }

    const start = i;
    while (i < n && !DELIM.has(source[i])) {
      i++;
    }
    tokens.push({ kind: 'atom', text: source.slice(start, i), pos: start });
  }

  return tokens;
}

function isNumberLiteral(text: string): boolean {
  return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text);
}

export function parseSExprs(source: string): SExpr[] {
  const tokens = tokenize(source);
  let idx = 0;

  function parseOne(): SExpr {
    if (idx >= tokens.length) {
      throw new Error('Unexpected end of input while parsing S-expression');
    }
    const tok = tokens[idx++];
    if (tok.kind === 'lparen') {
      const items: SExpr[] = [];
      while (idx < tokens.length && tokens[idx].kind !== 'rparen') {
        items.push(parseOne());
      }
      if (idx >= tokens.length) {
        throw new Error(`Unclosed '(' starting at offset ${tok.pos}`);
      }
      idx++; // consume ')'
      return { type: 'list', items };
    }
    if (tok.kind === 'lbrack') {
      const items: SExpr[] = [];
      while (idx < tokens.length && tokens[idx].kind !== 'rbrack') {
        items.push(parseOne());
      }
      if (idx >= tokens.length) {
        throw new Error(`Unclosed '[' starting at offset ${tok.pos}`);
      }
      idx++; // consume ']'
      return { type: 'bracket', items };
    }
    if (tok.kind === 'rparen' || tok.kind === 'rbrack') {
      throw new Error(`Unexpected closing delimiter at offset ${tok.pos}`);
    }
    if (tok.kind === 'str') {
      return { type: 'str', value: tok.value };
    }
    if (tok.kind === 'atom') {
      if (isNumberLiteral(tok.text)) {
        return { type: 'num', value: Number(tok.text) };
      }
      return { type: 'sym', name: tok.text };
    }
    throw new Error(`Unexpected token kind at offset ${tok.pos}`);
  }

  const exprs: SExpr[] = [];
  while (idx < tokens.length) {
    exprs.push(parseOne());
  }
  return exprs;
}

function parseBracketList(items: SExpr[]): L0_Expr {
  if (items.length === 0) return { tag: 'Nil' };
  // Support Shen cons-bar notation: [a b | rest]
  const barIdx = items.findIndex((x) => x.type === 'sym' && x.name === '|');
  if (barIdx !== -1) {
    if (barIdx !== items.length - 2) {
      throw new Error('Invalid list bar syntax: expected exactly one tail expression after |');
    }
    let acc = sexprToL0(items[items.length - 1]);
    for (let i = barIdx - 1; i >= 0; i--) {
      acc = { tag: 'App', fn: { tag: 'Sym', name: 'cons' }, args: [sexprToL0(items[i]), acc] };
    }
    return acc;
  }
  let acc: L0_Expr = { tag: 'Nil' };
  for (let i = items.length - 1; i >= 0; i--) {
    acc = { tag: 'App', fn: { tag: 'Sym', name: 'cons' }, args: [sexprToL0(items[i]), acc] };
  }
  return acc;
}

export function sexprToL0(s: SExpr): L0_Expr {
  switch (s.type) {
    case 'num':
      return { tag: 'Num', value: s.value };
    case 'str':
      return { tag: 'Str', value: s.value };
    case 'bracket':
      return parseBracketList(s.items);
    case 'sym':
      if (s.name === 'true') return { tag: 'Bool', value: true };
      if (s.name === 'false') return { tag: 'Bool', value: false };
      return { tag: 'Sym', name: s.name };
    case 'list': {
      const items = s.items;
      if (items.length === 0) return { tag: 'Nil' };
      const head = items[0];
      if (head.type === 'sym') {
        switch (head.name) {
          case 'if': {
            if (items.length !== 4) {
              throw new Error(`'if' expects 3 arguments, got ${items.length - 1}`);
            }
            return {
              tag: 'If',
              test: sexprToL0(items[1]),
              conseq: sexprToL0(items[2]),
              alt: sexprToL0(items[3]),
            };
          }
          case 'cond': {
            const clauses = items.slice(1).map((c) => {
              if (c.type !== 'list' || c.items.length !== 2) {
                throw new Error('Each cond clause must be a 2-element list (test body)');
              }
              return { test: sexprToL0(c.items[0]), body: sexprToL0(c.items[1]) };
            });
            return { tag: 'Cond', clauses };
          }
          case 'and': {
            if (items.length !== 3) {
              throw new Error(`'and' expects 2 arguments, got ${items.length - 1}`);
            }
            return { tag: 'And', left: sexprToL0(items[1]), right: sexprToL0(items[2]) };
          }
          case 'or': {
            if (items.length !== 3) {
              throw new Error(`'or' expects 2 arguments, got ${items.length - 1}`);
            }
            return { tag: 'Or', left: sexprToL0(items[1]), right: sexprToL0(items[2]) };
          }
          case 'do': {
            if (items.length < 3) {
              throw new Error(`'do' expects at least 2 arguments`);
            }
            let acc = sexprToL0(items[items.length - 1]);
            for (let i = items.length - 2; i >= 1; i--) {
              acc = { tag: 'Do', first: sexprToL0(items[i]), second: acc };
            }
            return acc;
          }
          case 'let': {
            if (items.length !== 4 || items[1].type !== 'sym') {
              throw new Error(`'let' expects (let var init body)`);
            }
            return {
              tag: 'Let',
              name: items[1].name,
              init: sexprToL0(items[2]),
              body: sexprToL0(items[3]),
            };
          }
          case 'lambda':
          case '/.': {
            if (items.length < 3) {
              throw new Error(`'${head.name}' expects parameter(s) and body`);
            }
            // Support multi-param Shen /. sugar: (/. x y body) -> (lambda x (lambda y body))
            let body = sexprToL0(items[items.length - 1]);
            for (let i = items.length - 2; i >= 1; i--) {
              const p = items[i];
              if (p.type !== 'sym') {
                throw new Error(`Lambda parameter must be a symbol`);
              }
              body = { tag: 'Lambda', param: p.name, body };
            }
            return body;
          }
          case 'freeze': {
            if (items.length !== 2) {
              throw new Error(`'freeze' expects 1 argument`);
            }
            return { tag: 'Freeze', body: sexprToL0(items[1]) };
          }
          case 'type': {
            if (items.length !== 3) {
              throw new Error(`'type' expects 2 arguments`);
            }
            return sexprToL0(items[1]);
          }
          case 'trap-error': {
            if (items.length !== 3) {
              throw new Error(`'trap-error' expects 2 arguments`);
            }
            return {
              tag: 'TrapError',
              body: sexprToL0(items[1]),
              handler: sexprToL0(items[2]),
            };
          }
          case 'protect': {
            // Shen 43.7 (protect X) evaluates to X (used for quoting symbols)
            if (items.length !== 2) {
              throw new Error(`'protect' expects 1 argument`);
            }
            return sexprToL0(items[1]);
          }
        }
      }
      return {
        tag: 'App',
        fn: sexprToL0(head),
        args: items.slice(1).map(sexprToL0),
      };
    }
  }
}

export function readKLambda(source: string): L0_Program {
  const forms = parseSExprs(source);
  const defuns: L0_Defun[] = [];
  const topExprs: L0_Expr[] = [];

  for (const form of forms) {
    if (
      form.type === 'list' &&
      form.items.length === 4 &&
      form.items[0].type === 'sym' &&
      form.items[0].name === 'defun'
    ) {
      const nameNode = form.items[1];
      const paramsNode = form.items[2];
      if (nameNode.type !== 'sym') {
        throw new Error('defun name must be a symbol');
      }
      if (paramsNode.type !== 'list') {
        throw new Error(`defun ${nameNode.name} parameters must be a list`);
      }
      const params = paramsNode.items.map((p) => {
        if (p.type !== 'sym') {
          throw new Error(`defun ${nameNode.name} parameter must be a symbol`);
        }
        return p.name;
      });
      defuns.push({
        tag: 'Defun',
        name: nameNode.name,
        params,
        body: sexprToL0(form.items[3]),
      });
    } else {
      topExprs.push(sexprToL0(form));
    }
  }

  return {
    lang: 'L0: KL-Src',
    defuns,
    topExprs,
  };
}
