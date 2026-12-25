// Looks for a common mistake in BC mods: text that other players control (the
// name of a crafted item, a hidden message …) is put into the page as HTML
// without escaping it first. Then someone else's text can run as code (XSS).
//
// It parses the code (never runs it) and follows values backwards from every
// place that writes HTML: through variables, helper functions and templates.
// A hit means "a person should look at this", not "this is a hole": it can't
// know what BC's server already filters, and it doesn't see other mistakes.
//
// findHoles(buffer) does this in its own process with a time and memory limit:
// the server has little memory, and a very big mod is then skipped (TooBig).
// On a PC: node src/scripts/modholes.js <mod>
const fs = require('fs');
const os = require('os');
const { fork } = require('child_process');

const VERSION = 1; // raise when the rules change: every mod is read again
const TIMEOUT_MS = 20000;
const MEMORY_MB = 90;
const MAX_DEPTH = 14;
const MAX_HITS = 200;

// Functions whose result is harmless, whatever goes in
const SAFE =
  /sanitiz|escape|entities|encode|^esc([A-Z_]|$)|^(?:Number|parseInt|parseFloat|TextGet|toFixed|toLocaleTimeString|toLocaleDateString|getTime|indexOf|findIndex|includes|has|some|every|test|startsWith|endsWith|CharacterNickname|ChatRoomCurrentTime)$/i;
// These give back (a part of) the text they're called on
const PASSES =
  /^(?:replace|replaceAll|trim|trimStart|trimEnd|slice|substring|substr|toString|toLowerCase|toUpperCase|toLocaleLowerCase|toLocaleUpperCase|join|concat|split|map|filter|flatMap|normalize|padEnd|padStart|at|pop|shift|find|repeat|flat|reverse|sort|get|values|entries|from|String|stringify|parse)$/;
// What other players can fill with anything
const FOREIGN =
  /^(?:Content|Dictionary|Message|BeepMessage|Description|Title|ItemName|Hint|nodeValue|textContent|text|message|content|description|note|title|name|Text|trigger|reason)$/;
// Objects that come from someone else's game
const FOREIGN_ROOT = /^(?:data|message|msg|packet|payload|sender|beep)$/i;
// Our own player, the game's own lists, numbers
const OWN =
  /^(?:Player|this\.context|document|window|console|navigator|event|e\.target)\b|\bAsset\b|\bAssetGet\b|\.(?:length|MemberNumber|id|ID|Nickname|LabelColor|color|Color)$/;

class TooBig extends Error {}

const isFunction = n => /^(?:Function|ArrowFunction)/.test(n?.type || '');
const nameOf = n =>
  n?.type === 'Identifier'
    ? n.name
    : n?.type === 'PrivateIdentifier'
      ? `#${n.name}`
      : n?.type === 'Literal'
        ? String(n.value)
        : '?';
const calleeName = call =>
  call.callee.type === 'MemberExpression'
    ? nameOf(call.callee.property)
    : nameOf(call.callee);

/** `a.b[0].c` as text. */
function chain(n) {
  if (!n) return '?';
  if (n.type === 'Identifier') return n.name;
  if (n.type === 'ThisExpression') return 'this';
  if (n.type === 'ChainExpression') return chain(n.expression);
  if (n.type === 'CallExpression') return `${chain(n.callee)}()`;
  if (n.type === 'MemberExpression')
    return (
      chain(n.object) +
      (n.computed && n.property.type !== 'Literal'
        ? '[]'
        : `.${nameOf(n.property)}`)
    );
  return '?';
}

/** true / false for `true`, `!1` …, undefined if it isn't a fixed value. */
function constant(n) {
  if (n?.type === 'Literal') return !!n.value;
  if (n?.type === 'UnaryExpression' && n.operator === '!') {
    const v = constant(n.argument);
    return v === undefined ? undefined : !v;
  }
  return undefined;
}

function parse(code) {
  const acorn = require('acorn');
  const options = {
    ecmaVersion: 'latest',
    allowReturnOutsideFunction: true,
    allowHashBang: true,
  };
  try {
    return acorn.parse(code, { ...options, sourceType: 'module' });
  } catch {
    return acorn.parse(code, { ...options, sourceType: 'script' });
  }
}

/** Every function with its variables, every call and every place writing HTML. */
function collect(tree) {
  const scope = (parent, params = []) => ({
    parent,
    params, // [{ name, fallback }]
    vars: new Map(), // name → [expressions it was set to]
    returns: [],
    raw: new Map(), // parameter that ends up as HTML → condition or null
  });
  const top = scope(null);
  const byName = new Map(); // function name → [scopes]
  const byBody = new Map(); // function node → scope
  const calls = [];
  const sinks = []; // [expression, scope, what, position]

  const member = (object, property, computed) => ({
    type: 'MemberExpression',
    object: object || { type: 'Identifier', name: '?' },
    property,
    computed,
  });
  const bind = (f, target, value) => {
    if (target?.type === 'AssignmentPattern') target = target.left;
    if (target?.type === 'Identifier') {
      if (!f.vars.has(target.name)) f.vars.set(target.name, []);
      if (value) f.vars.get(target.name).push(value);
    } else if (target?.type === 'ObjectPattern') {
      for (const p of target.properties)
        if (p.type === 'Property')
          bind(f, p.value, member(value, p.key, p.computed));
    } else if (target?.type === 'ArrayPattern') {
      for (const e of target.elements)
        if (e)
          bind(f, e, member(value, { type: 'Identifier', name: 'item' }, true));
    }
  };
  const ownerOf = (f, name) => {
    for (let s = f; s; s = s.parent)
      if (s.vars.has(name) || s.params.some(p => p?.name === name)) return s;
    return null;
  };

  const todo = [[tree, top, null]];
  while (todo.length) {
    const [n, f, name] = todo.pop();
    let inner = f;
    if (isFunction(n)) {
      inner = scope(
        f,
        n.params.map(p =>
          p.type === 'AssignmentPattern' && p.left.type === 'Identifier'
            ? { name: p.left.name, fallback: p.right }
            : p.type === 'Identifier'
              ? { name: p.name }
              : null,
        ),
      );
      byBody.set(n, inner);
      // function ({ text }) …: like a variable taken from the parameter
      n.params.forEach((p, i) => {
        const target = p.type === 'AssignmentPattern' ? p.left : p;
        if (
          /Pattern$/.test(target.type) &&
          target.type !== 'AssignmentPattern'
        ) {
          inner.params[i] = { name: `(${i})` };
          bind(inner, target, { type: 'Identifier', name: `(${i})` });
        }
      });
      const own = n.id?.name || name;
      if (own && own !== '?') {
        if (!byName.has(own)) byName.set(own, []);
        byName.get(own).push(inner);
      }
      if (n.type === 'FunctionDeclaration' && n.id) bind(f, n.id, null);
      if (n.type === 'ArrowFunctionExpression' && n.expression)
        inner.returns.push(n.body);
    } else if (n.type === 'VariableDeclarator') bind(f, n.id, n.init);
    else if (n.type === 'ReturnStatement' && n.argument)
      f.returns.push(n.argument);
    else if (n.type === 'ForOfStatement')
      bind(
        f,
        n.left.type === 'VariableDeclaration'
          ? n.left.declarations[0].id
          : n.left,
        n.right,
      );
    else if (n.type === 'AssignmentExpression') {
      if (n.left.type === 'Identifier')
        bind(ownerOf(f, n.left.name) || f, n.left, n.right);
      else if (
        n.left.type === 'MemberExpression' &&
        /^(?:inner|outer)HTML$/.test(nameOf(n.left.property))
      )
        sinks.push([n.right, f, nameOf(n.left.property), n.start]);
    } else if (n.type === 'CallExpression') {
      calls.push([n, f]);
      const c = calleeName(n);
      if (c === 'insertAdjacentHTML')
        sinks.push([n.arguments[1], f, c, n.start]);
      else if (
        c === 'ChatRoomSendLocal' ||
        c === 'createContextualFragment' ||
        (c === 'write' && /document/.test(chain(n.callee)))
      )
        sinks.push([n.arguments[0], f, c, n.start]);
    } else if (n.type === 'ObjectExpression') {
      const props = {};
      for (const p of n.properties)
        if (p.type === 'Property') props[nameOf(p.key)] = p.value;
      if (props.innerHTML && !isFunction(props.innerHTML))
        sinks.push([props.innerHTML, f, 'innerHTML', n.start]);
      // BC shows these without escaping
      if (props.Type?.value === 'LocalMessage' && props.Content)
        sinks.push([props.Content, f, 'LocalMessage', n.start]);
    }

    for (const k in n) {
      const v = n[k];
      if (!v || typeof v !== 'object') continue;
      if (Array.isArray(v)) {
        for (const x of v)
          if (typeof x?.type === 'string') todo.push([x, inner, null]);
      } else if (typeof v.type === 'string') {
        let called = null;
        if (isFunction(v)) {
          if (n.type === 'VariableDeclarator') called = nameOf(n.id);
          else if (n.type === 'AssignmentExpression')
            called = nameOf(
              n.left.type === 'MemberExpression' ? n.left.property : n.left,
            );
          else if (
            /^(?:Property|MethodDefinition|PropertyDefinition)$/.test(n.type)
          )
            called = nameOf(n.key);
        }
        todo.push([v, inner, called]);
      }
    }
  }
  return { byName, byBody, calls, sinks, ownerOf };
}

/** What another player could have filled, as a short name, or null. */
function foreign(path) {
  const parts = path.split('.');
  const last = parts.at(-1).replace(/\[\]|\(\)/g, '');
  if (OWN.test(path) || parts.length < 2) return null;
  if (/Craft\??$/.test(parts.at(-2)) && /^(?:Name|Description)$/.test(last))
    return `Craft.${last}`;
  if (FOREIGN.test(last)) return last;
  // data[0] is a list of numbers more often than a message
  return FOREIGN_ROOT.test(parts[0]) && parts.length === 2 && !/^\d/.test(last)
    ? path
    : null;
}

/**
 * @returns {{ key: string, code: string }[]} places where text from others
 * may end up as HTML. `key` survives a new build (no names of variables).
 */
function scanHoles(code) {
  const { byName, byBody, calls, sinks, ownerOf } = collect(parse(code));
  const hits = new Map();
  const ids = new Map(); // for "seen" keys
  const idOf = x => ids.get(x) ?? ids.set(x, ids.size).get(x);

  // What is this expression made of? `on.leaf(path)` for values from outside,
  // `on.param(scope, index, condition)` for parameters of the function it's in.
  function follow(e, f, on, seen, depth, condition = null) {
    if (!e || depth > MAX_DEPTH) return;
    const next = (x, g = f, o = on, c = condition) =>
      follow(x, g, o, seen, depth + 1, c);
    switch (e.type) {
      case 'TemplateLiteral':
        return e.expressions.forEach(x => next(x));
      case 'BinaryExpression':
        if (e.operator !== '+') return;
        next(e.left);
        return next(e.right);
      case 'LogicalExpression':
        if (e.operator !== '&&') next(e.left);
        return next(e.right);
      case 'ConditionalExpression': {
        // escape ? escapeHtml(text) : text
        let test = e.test;
        let want = true;
        while (test.type === 'UnaryExpression' && test.operator === '!') {
          test = test.argument;
          want = !want;
        }
        const i =
          test.type === 'Identifier'
            ? f.params.findIndex(p => p?.name === test.name)
            : -1;
        next(e.consequent, f, on, i < 0 ? condition : { f, i, want });
        return next(
          e.alternate,
          f,
          on,
          i < 0 ? condition : { f, i, want: !want },
        );
      }
      case 'ChainExpression':
        return next(e.expression);
      case 'AwaitExpression':
        return next(e.argument);
      case 'SequenceExpression':
        return next(e.expressions.at(-1));
      case 'ArrayExpression':
        return e.elements.forEach(x => next(x));
      case 'AssignmentExpression':
        return next(e.right);
      case 'Identifier': {
        const owner = ownerOf(f, e.name);
        if (!owner) return;
        const i = owner.params.findIndex(p => p?.name === e.name);
        if (i >= 0) on.param(owner, i, condition);
        const id = `${idOf(owner)}:${e.name}`;
        if (seen.has(id)) return;
        seen.add(id);
        for (const v of owner.vars.get(e.name) || []) next(v, owner);
        return;
      }
      case 'MemberExpression': {
        const hit = foreign(chain(e));
        if (hit) return on.leaf(hit);
        // list[i], and fields taken from a local object: look at the object
        if (e.computed) next(e.object);
        return;
      }
      case 'CallExpression': {
        const c = calleeName(e);
        if (SAFE.test(c)) return;
        // pick(list)(a, b): some function we can't name gets the text
        if (e.callee.type === 'CallExpression')
          return e.arguments.forEach(x => next(x));
        if (PASSES.test(c) || c === 'String') {
          const [first] = e.arguments;
          if (
            c.startsWith('replace') &&
            /&lt;|&#0?60;/.test(code.slice(e.start, e.end))
          )
            return;
          if (e.callee.type === 'MemberExpression' && !byBody.has(first))
            next(e.callee.object);
          if (/^(?:concat|from|String|stringify|parse|join)$/.test(c))
            e.arguments.forEach(x => next(x));
          // list.map(x => `<li>${x.name}</li>`)
          const g = byBody.get(first);
          if (g && /^(?:map|flatMap|replace|replaceAll)$/.test(c))
            for (const r of g.returns)
              next(r, g, {
                leaf: on.leaf,
                param: (s, i, w) =>
                  s === g
                    ? i === 0 && next(e.callee.object)
                    : on.param(s, i, w),
              });
          else if (g) next(e.callee.object);
          return;
        }
        const targets = byName.get(c) || [];
        if (targets.length > 3) return; // too common a name to know which one
        for (const g of targets) {
          const id = `r${idOf(g)}`;
          if (seen.has(id)) continue;
          seen.add(id);
          for (const r of g.returns)
            next(r, g, {
              leaf: on.leaf,
              param: (s, i, w) =>
                s === g ? next(e.arguments[i]) : on.param(s, i, w),
            });
        }
      }
    }
  }

  // Follow one place back. True if a new parameter turned out to be HTML.
  function look(e, f, what, at) {
    let found = false;
    follow(
      e,
      f,
      {
        leaf(path) {
          const key = `${path} → ${what}`;
          if (!hits.has(key)) hits.set(key, new Set());
          hits.get(key).add(at);
        },
        param(s, i, condition) {
          const known = s.raw.get(i);
          if (known === null || (known && condition)) return;
          const own = condition?.f === s ? condition : null;
          s.raw.set(i, own && { ...own, what });
          if (!own) (s.what ||= new Map()).set(i, what);
          found = true;
        },
      },
      new Set(),
      0,
    );
    return found;
  }

  for (const s of sinks) look(...s);
  // Helper functions: whoever calls them with such text writes HTML too
  for (let round = 0; round < 6; round++) {
    let found = false;
    for (const [call, f] of calls) {
      const c = calleeName(call);
      const targets = byName.get(c) || [];
      if (!targets.length || targets.length > 6 || SAFE.test(c)) continue;
      for (const g of targets)
        for (const [i, condition] of g.raw) {
          if (condition) {
            const arg = call.arguments[condition.i];
            const value = constant(arg || g.params[condition.i]?.fallback);
            // left out without a default value: undefined, so false
            if ((value ?? (arg ? condition.want : false)) !== condition.want)
              continue;
          }
          const what = condition?.what || g.what?.get(i) || 'HTML';
          if (look(call.arguments[i], f, what, call.start)) found = true;
        }
    }
    if (!found) break;
  }

  return [...hits]
    .flatMap(([key, places]) =>
      [...places].map(at => ({
        key,
        code: code
          .slice(at, at + 240)
          .replace(/\s+/g, ' ')
          .slice(0, 160),
      })),
    )
    .slice(0, MAX_HITS);
}

/**
 * scanHoles() in its own small process: its memory is free again afterwards,
 * it knows nothing of the bot (no token), and if the server runs out of memory
 * it's the one that gets stopped. Throws TooBig when the limits are reached.
 */
function findHoles(buffer, { memoryMb = MEMORY_MB } = {}) {
  return new Promise((resolve, reject) => {
    // Measured: 70 MB for a small mod, 140 for the biggest ones that fit
    const need =
      55 + Math.min(memoryMb + 10, 15 + (40 * buffer.length) / 1048576);
    if (os.freemem() < need * 1048576)
      return reject(new Error('Not enough free memory right now.'));
    const child = fork(__filename, [], {
      env: { MODHOLES: '1' },
      cwd: '/', // not writable: out of memory would leave a huge core file
      execArgv: [`--max-old-space-size=${memoryMb}`, '--max-semi-space-size=2'],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const timer = setTimeout(() => {
      reject(new TooBig('took too long'));
      child.kill('SIGKILL');
    }, TIMEOUT_MS);
    child.once('message', ({ hits, error }) =>
      error ? reject(new Error(error)) : resolve(hits),
    );
    child.once('error', reject);
    // After an answer this has no effect; without one it ran out of memory
    child.once('exit', () => {
      clearTimeout(timer);
      reject(new TooBig('too big'));
    });
    child.send(buffer, () => {}); // if it's gone already, "exit" tells
  });
}

if (process.env.MODHOLES && process.send) {
  try {
    fs.writeFileSync('/proc/self/oom_score_adj', '1000');
  } catch {
    // not on Linux
  }
  process.once('message', buffer => {
    let answer;
    try {
      answer = { hits: scanHoles(Buffer.from(buffer).toString('utf8')) };
    } catch (e) {
      answer = { error: String(e.message).slice(0, 200) };
    }
    process.send(answer, () => process.disconnect());
  });
}

module.exports = { findHoles, scanHoles, TooBig, VERSION };
