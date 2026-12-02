import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const projectRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export const BUNDLE_TARGETS = Object.freeze([
  { entry: 'lib/index.js', outfile: 'lib/bundle-index.mjs' },
  { entry: 'lib/engine-entry.js', outfile: 'lib/bundle-engine.mjs' },
]);

export const BUNDLE_OUTPUT_SET = new Set(BUNDLE_TARGETS.map((t) => t.outfile));

export function listBundleSourceFiles(root = projectRoot) {
  const files = [];
  function visit(relDir) {
    const absDir = path.join(root, relDir);
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        visit(rel);
      } else if (entry.isFile() && entry.name.endsWith('.js')) {
        files.push(rel);
      }
    }
  }
  visit('lib');
  return files.sort();
}

export function computeBundleSourceSha256(root = projectRoot) {
  const hash = createHash('sha256');
  for (const rel of listBundleSourceFiles(root)) {
    const normalized = fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
    hash.update(rel);
    hash.update('\0');
    hash.update(normalized);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function assertNoRelativeImports(code, label) {
  const relImportRe = /(?:^|[;\n])\s*(?:import|export)\b[^'"\n;]*?\bfrom\s*['"](\.\.?\/[^'"]*)['"]|(?:^|[;\n])\s*import\s*['"](\.\.?\/[^'"]*)['"]|\bimport\s*\(\s*['"](\.\.?\/[^'"]*)['"]\s*\)/gm;
  const match = relImportRe.exec(code);
  if (match) {
    const spec = match[1] || match[2] || match[3];
    throw new Error(`${label} contains disallowed relative import: ${spec}`);
  }
}

export async function generateBundles({ root = projectRoot, checkOnly = false } = {}) {
  const { build } = await import('esbuild');
  const sourceSha256 = computeBundleSourceSha256(root);
  const results = [];

  for (const { entry, outfile } of BUNDLE_TARGETS) {
    const built = await build({
      entryPoints: [path.join(root, entry)],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node24',
      external: ['node:*'],
      sourcemap: false,
      minify: false,
      legalComments: 'none',
      write: false,
    });
    if (!built.outputFiles || built.outputFiles.length !== 1) {
      throw new Error(`Expected single output for ${entry}`);
    }
    const header = `// @weave-bundle entry=${entry} sourceSha256=${sourceSha256}\n`;
    const content = header + built.outputFiles[0].text;
    assertNoRelativeImports(content, outfile);

    const outPath = path.join(root, outfile);
    if (checkOnly) {
      if (!fs.existsSync(outPath)) {
        throw new Error(`Missing compiled bundle: ${outfile}. Run npm run build:bundles.`);
      }
      const existing = fs.readFileSync(outPath, 'utf8').replace(/\r\n/g, '\n');
      if (existing !== content.replace(/\r\n/g, '\n')) {
        throw new Error(`Stale compiled bundle: ${outfile}. Run npm run build:bundles.`);
      }
    } else {
      fs.writeFileSync(outPath, content, 'utf8');
    }
    results.push({ entry, outfile, bytes: Buffer.byteLength(content, 'utf8'), sourceSha256 });
  }
  return results;
}

const isCli =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isCli) {
  const checkOnly = process.argv.includes('--check');
  const results = await generateBundles({ checkOnly });
  console.log(JSON.stringify({ ok: true, checkOnly, bundles: results }, null, 2));
}
