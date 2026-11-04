#!/usr/bin/env node
/**
 * Audit statique du câblage UI.
 *
 * Cherche les contrôles visibles qui ne peuvent rien déclencher :
 *   - <button> sans onClick, sans type submit/reset, sans attribut form,
 *     sans {...spread} et non disabled ;
 *   - <a> sans href, avec href="#" / "" / "javascript:void(0)" ;
 *   - <Link to=""> ou cible vide ;
 *   - handlers explicitement vides : onClick={() => {}} / () => undefined.
 *
 * Sortie : une ligne par suspicion, groupée par fichier. Code 1 si au moins
 * une suspicion (utilisable en CI), 0 sinon.
 *
 * Usage : node scripts/audit-ui-wiring.mjs [--json]
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC = join(ROOT, 'src');
const json = process.argv.includes('--json');

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (full.endsWith('.tsx')) out.push(full);
  }
  return out;
}

const isBlankHandler = (node) => {
  // () => {} | () => undefined | function () {} (sans return)
  if (ts.isArrowFunction(node)) {
    const { body } = node;
    if (ts.isBlock(body) && body.statements.length === 0) return true;
    if (body.kind === ts.SyntaxKind.Identifier && body.text === 'undefined') return true;
    if (ts.isBlock(body) && body.statements.length === 1 && ts.isExpressionStatement(body.statements[0])) {
      const expr = body.statements[0].expression;
      if (expr.kind === ts.SyntaxKind.Identifier && expr.text === 'undefined') return true;
    }
  }
  return false;
};

const attrName = (attr) => (ts.isJsxAttribute(attr) && ts.isIdentifier(attr.name) ? attr.name.text : null);

const literalValue = (attr) => {
  if (!attr || !ts.isJsxAttribute(attr) || !attr.initializer) return null;
  if (ts.isStringLiteral(attr.initializer)) return attr.initializer.text;
  return null;
};

const findings = [];
const stats = { files: 0, buttons: 0, links: 0, forms: 0 };

for (const file of walk(SRC)) {
  stats.files += 1;
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const rel = relative(ROOT, file);
  const line = (node) => source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
  const report = (node, message) => findings.push({ file: rel, line: line(node), message });

  const visit = (node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = ts.isIdentifier(node.tagName) ? node.tagName.text : null;
      if (tag === 'button') stats.buttons += 1;
      if (tag === 'a' || tag === 'Link') stats.links += 1;
      if (tag === 'form') stats.forms += 1;
      const attrs = node.attributes.properties;
      const names = attrs.map(attrName).filter(Boolean);
      const hasSpread = attrs.some((a) => ts.isJsxSpreadAttribute(a));
      const byName = (name) => attrs.find((a) => attrName(a) === name);

      if (tag === 'button') {
        const disabled = byName('disabled');
        const type = literalValue(byName('type'));
        const isSubmit = type === 'submit' || type === 'reset';
        const hasForm = Boolean(byName('form'));
        const hasClick = Boolean(byName('onClick'));
        if (!hasSpread && !disabled && !isSubmit && !hasForm && !hasClick) {
          report(node, '<button> sans onClick, sans type submit/reset et sans form');
        }
        const click = byName('onClick');
        if (click && ts.isJsxAttribute(click) && click.initializer && ts.isJsxExpression(click.initializer)) {
          const expr = click.initializer.expression;
          if (expr && isBlankHandler(expr)) report(node, 'onClick vide');
        }
      }

      if (tag === 'form') {
        const hasSubmit = Boolean(byName('onSubmit'));
        const action = byName('action');
        if (!hasSpread && !hasSubmit && !action) report(node, '<form> sans onSubmit ni action');
      }

      if (tag === 'a') {
        const href = byName('href');
        if (!hasSpread && !href) report(node, '<a> sans href');
        const value = literalValue(href);
        if (value !== null && ['', '#', 'javascript:void(0)', 'javascript:;'].includes(value.trim())) {
          report(node, `<a href="${value}">`);
        }
      }

      if (tag === 'Link') {
        const to = byName('to');
        const value = literalValue(to);
        if (value !== null && !value.trim()) report(node, '<Link to="">');
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

const byFile = new Map();
for (const f of findings) {
  if (!byFile.has(f.file)) byFile.set(f.file, []);
  byFile.get(f.file).push(f);
}

if (json) {
  console.log(JSON.stringify(findings, null, 2));
} else {
  for (const [file, items] of [...byFile.entries()].sort()) {
    console.log(`\n${file} (${items.length})`);
    for (const item of items) console.log(`  L${item.line}: ${item.message}`);
  }
  const scope = `${stats.files} fichiers TSX, ${stats.buttons} boutons, ${stats.links} liens, ${stats.forms} formulaires`;
  console.log(
    findings.length
      ? `\n${findings.length} suspicion(s) dans ${byFile.size} fichier(s) — ${scope}.`
      : `\n✓ Aucune suspicion — ${scope}.`,
  );
}

process.exit(findings.length ? 1 : 0);
