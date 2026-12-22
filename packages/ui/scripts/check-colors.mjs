import { globSync, readFileSync } from "node:fs";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { generate, ident, lexer, parse, walk } from "css-tree";
import ts from "typescript";

const ui = fileURLToPath(new URL("../", import.meta.url));
const tokensFile = "src/design/tokens.css";
const colorFunctions = [
  "rgb", "rgba", "hsl", "hsla", "hwb", "lab", "lch", "oklab", "oklch", "color",
  "color-mix", "light-dark", "device-cmyk", "contrast-color", "color-contrast",
];
const hex = /^(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const embeddedColor = new RegExp(
  `#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{4}|[0-9a-f]{3})\\b|\\b(?:${colorFunctions.join("|")})\\s*\\(`,
  "i",
);
const failures = [];

function report(file, line, literal) {
  failures.push(`${file}:${line}: use a design token for ${literal}`);
}

function colorProperty(name = "") {
  return /^--|color|^(background|border|outline|fill|stroke|shadow|boxShadow|textShadow|filter|textDecoration|textEmphasis)/i.test(name);
}

function checkValue(ast, reportColor, skip = () => false) {
  walk(ast, (node) => {
    if (skip(node)) return walk.skip;
    if (node.type === "Hash" && hex.test(node.value)) reportColor(node);
    if (node.type === "Function" && colorFunctions.includes(ident.decode(node.name).toLowerCase())) reportColor(node);
    if (node.type !== "Identifier") return;
    const name = ident.decode(node.name).toLowerCase();
    if (name === "transparent" || lexer.matchType("named-color", name).matched || lexer.matchType("system-color", name).matched) {
      reportColor(node);
    }
  });
}

function inspectCss(file, content, context, line = 1) {
  const ast = parse(content, { context, filename: file, positions: true, line, parseCustomProperty: true });
  const reportNode = (node) => report(file, node.loc?.start.line ?? line, generate(node));
  if (context === "value") {
    checkValue(ast, reportNode);
    return;
  }
  walk(ast, {
    visit: "Declaration",
    enter({ property, value }) {
      if (file !== tokensFile || !property.startsWith("--")) checkValue(value, reportNode);
    },
  });
}

function lineAt(source, offset) {
  return source.slice(0, offset).split("\n").length;
}

function inspectText(file, value, property, line) {
  if (property === "style") {
    inspectCss(file, value, "declarationList", line);
  } else if (colorProperty(property) || property === "theme-color") {
    inspectCss(file, value, "value", line);
  } else {
    const match = embeddedColor.exec(value);
    if (match) report(file, line, match[0]);
  }
}

function inspectMarkup(file, source) {
  for (const block of source.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) {
    inspectCss(file, block[1], "stylesheet", lineAt(source, block.index));
  }
  for (const tag of source.matchAll(/<[a-z][\w:-]*\b[^>]*>/gi)) {
    const themeColor = /^<meta\b/i.test(tag[0]) && /\bname\s*=\s*["']?theme-color\b/i.test(tag[0]);
    for (const attribute of tag[0].matchAll(/\s([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
      const [, name, doubleQuoted, singleQuoted, unquoted] = attribute;
      const property = themeColor && name === "content" ? "theme-color" : name;
      if (property === "style" || property === "theme-color" || colorProperty(property)) {
        inspectText(file, doubleQuoted ?? singleQuoted ?? unquoted, property, lineAt(source, tag.index + attribute.index));
      }
    }
  }
}

function inspectScript(file, source) {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  function visit(node) {
    if (ts.isStringLiteralLike(node)) {
      const value = ts.isJsxExpression(node.parent) ? node.parent : node;
      const parent = value.parent;
      const assignment = ts.isBinaryExpression(parent) && parent.right === value ? parent.left : undefined;
      let property;
      if ((ts.isJsxAttribute(parent) || ts.isPropertyAssignment(parent)) && parent.initializer === value) property = parent.name.text;
      if (assignment && ts.isPropertyAccessExpression(assignment)) property = assignment.name.text;
      if (ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression) &&
        ["setProperty", "setAttribute"].includes(parent.expression.name.text) && parent.arguments[1] === value &&
        ts.isStringLiteralLike(parent.arguments[0])) property = parent.arguments[0].text;
      const line = ast.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      inspectText(file, node.text, property, line);
    }
    if (ts.isArrayLiteralExpression(node) && ts.isPropertyAssignment(node.parent) &&
      colorProperty(node.parent.name.text) && node.elements.length >= 3 && node.elements.every(ts.isNumericLiteral)) {
      report(file, ast.getLineAndCharacterOfPosition(node.getStart()).line + 1, node.getText(ast));
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
}

// The active Dockview theme inherits upstream geometry, but never its palette.
// Check both theme variables and literal declarations in the shared stylesheet.
function checkDockviewTheme() {
  const source = file => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  const sheet = file => parse(source(file), { positions: true, parseCustomProperty: true });
  const tokens = new Set();
  walk(sheet(tokensFile), { visit: "Declaration", enter: d => tokens.add(d.property) });
  const mappings = new Map();
  const overrides = new Map();
  const scope = ":where(.unimux-dock-theme) ";
  walk(sheet("src/dockview.css"), {
    visit: "Declaration",
    enter(d) {
      this.rule?.prelude.children?.forEach(selector => {
        const name = generate(selector);
        if (name === ".unimux-dock-theme") mappings.set(d.property, d.value);
        if (name.startsWith(scope)) {
          overrides.set(`${name.slice(scope.length)}:${d.property}`, d.value);
        }
      });
    },
  });
  function tokenBacked(value, seen = new Set()) {
    if (!value) return false;
    let found = false;
    let resolved = true;
    walk(value, node => {
      if (node.type !== "Function" || node.name !== "var") return;
      found = true;
      const name = node.children.first?.name;
      if (!tokens.has(name) && (seen.has(name) || !tokenBacked(mappings.get(name), new Set([...seen, name])))) resolved = false;
    });
    return found && resolved;
  }
  const file = "node_modules/dockview-react/dist/styles/dockview.css";
  walk(sheet(file), {
    visit: "Declaration",
    enter(d) {
      let hasLiteral = false;
      checkValue(d.value, () => { hasLiteral = true; });
      if (!hasLiteral) return;
      this.rule?.prelude.children?.forEach(selector => {
        const name = generate(selector);
        // Unselected themes and unused debug rendering are not app UI.
        if (name.includes(".dv-debug") || /\.dockview-theme-(?!dark\b)[\w-]+/.test(name)) return;
        if (name === ".dockview-theme-dark" && tokenBacked(mappings.get(d.property))) return;
        if (tokenBacked(overrides.get(`${name}:${d.property}`))) return;
        // A literal fallback is unreachable when the theme supplies the variable.
        let unresolved = false;
        checkValue(d.value, () => { unresolved = true; }, node => node.type === "Function" && node.name === "var" &&
          tokenBacked(mappings.get(node.children.first?.name)));
        if (unresolved) report(file, d.loc.start.line, `${name} { ${d.property}: ${generate(d.value)} }`);
      });
    },
  });
}

for (const path of globSync([
  "**/*.{css,html,svg,xml,jsx,tsx,js,mjs,cjs,ts,rs}",
  "src-tauri/**/*.json",
  "../mobile/index.html", "../mobile/src/**/*.{css,svg,ts,tsx}",
  "../mobile/src-tauri/tauri.conf.json", "../mobile/src-tauri/src/**/*.rs",
], { cwd: ui, exclude: ["**/node_modules/**", "dist/**", "test-results/**", "playwright-report/**", "src-tauri/target/**", "src-tauri/gen/**"] })) {
  const file = path.replaceAll("\\", "/");
  // The desktop logo is standalone brand artwork with fixed colors.
  if (file === "src-tauri/icons/source.svg") continue;
  const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  switch (extname(file)) {
    case ".css": inspectCss(file, source, "stylesheet"); break;
    case ".html": case ".svg": case ".xml": inspectMarkup(file, source); break;
    case ".rs": {
      for (const literal of source.matchAll(/"([^"\n]*)"|\bColor\s*\(\s*\d[^)]+\)/g)) {
        const line = lineAt(source, literal.index);
        if (literal[1] !== undefined) inspectText(file, literal[1], undefined, line);
        else report(file, line, literal[0]);
      }
      break;
    }
    default: inspectScript(file, source);
  }
}

checkDockviewTheme();

if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
}
