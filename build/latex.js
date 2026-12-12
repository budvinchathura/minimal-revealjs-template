// <latex> blocks: real LaTeX (TikZ, pgfplots, any package) compiled at build
// time with the local TeX distribution and inlined into the slide as SVG.
//
//   <latex src="loss-plot.tex" width="60%" alt="Training loss"></latex>
//   <latex scale="2"><script type="text/x-latex">
//     \begin{tikzpicture} \draw[->] (0,0) -- (2,1); \end{tikzpicture}
//   </script></latex>
//
// - src is relative to the latex/ folder, which is also the working directory
//   of the compile, so \input{...} and pgfplots tables can use relative paths.
// - A file without \documentclass is a document body; it is wrapped in a
//   standalone document together with latex/preamble.tex (if present).
// - width sets the display width (e.g. "60%", "800px"); otherwise the figure is
//   shown at `scale` times its natural size (default 3, so 10pt text in the
//   figure is about as large as the slide's body text).
// - Results are cached in node_modules/.cache/latex, keyed by the block source,
//   the preamble and the content of every project file the compile read.
//
// Requires `latex` and `dvisvgm` on PATH (TeX Live or MiKTeX).

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { slideLabel } from './math.js';

const run = promisify(execFile);

// pgf (TikZ, pgfplots) must emit dvisvgm-compatible drawing commands.
const DRIVER = '\\def\\pgfsysdriver{pgfsys-dvisvgm.def}';
const DEFAULT_SCALE = 3;

export async function renderLatexBlocks(doc, { latexDir, cacheDir, warn }) {
  const blocks = doc.querySelectorAll('latex');
  if (!blocks.length) {
    return;
  }
  await fs.mkdir(cacheDir, { recursive: true });
  const preamble = await fs.readFile(path.join(latexDir, 'preamble.tex'), 'utf8').catch(() => '');
  const cwd = (await fs.stat(latexDir).catch(() => null)) ? latexDir : cacheDir;

  // One at a time, so identical blocks never write the same cache files at once.
  for (const block of blocks) {
    const label = block.getAttribute('src') ?? 'inline <latex> block';
    try {
      const body = await blockSource(block, latexDir);
      const { source, bodyLine } = wrapDocument(body, preamble);
      const key = hash(source).slice(0, 16);
      const svg = await compile(source, { base: path.join(cacheDir, key), cwd, latexDir, bodyLine });
      // The compiled document without the build-only driver line, for copy-latex.js.
      block.replaceWith(figure(doc, block, prefixIds(svg, key), source.replace(DRIVER, '').trimStart()));
    } catch (error) {
      if (!(error instanceof LatexError)) {
        throw error;
      }
      warn(`LaTeX error in ${label}: ${error.message}${slideLabel(block)}`);
      const box = doc.createElement('span');
      box.className = 'latex latex-error';
      box.textContent = `LaTeX error in ${label}: ${error.message}`;
      block.replaceWith(box);
    }
  }
}

class LatexError extends Error {}

async function blockSource(block, latexDir) {
  const src = block.getAttribute('src');
  if (src) {
    return fs.readFile(path.resolve(latexDir, src), 'utf8').catch(() => {
      throw new LatexError(`file not found: ${path.relative(process.cwd(), path.resolve(latexDir, src))}`);
    });
  }
  return block.querySelector('script[type="text/x-latex"]')?.textContent ?? block.textContent;
}

function wrapDocument(body, preamble) {
  const isDocument = /\\documentclass/.test(body);
  const head = isDocument
    ? `${DRIVER}\n`
    : `${DRIVER}\n\\documentclass[varwidth=20cm,border=1pt]{standalone}\n${preamble.trim()}\n\\begin{document}\n`;
  const tail = isDocument ? '' : '\n\\end{document}\n';
  // bodyLine lets error line numbers refer to the source file, not the wrapper.
  return { source: head + body.trimEnd() + tail, bodyLine: head.split('\n').length };
}

async function compile(source, { base, cwd, latexDir, bodyLine }) {
  const cached = await readCache(base);
  if (cached) {
    return cached;
  }

  await fs.writeFile(`${base}.tex`, source);
  try {
    const outputDir = `-output-directory=${path.dirname(base)}`;
    // -recorder lists the files read, in the .fls file.
    const args = ['-interaction=nonstopmode', '-halt-on-error', '-recorder', outputDir, `${base}.tex`];
    await runTool('latex', args, { cwd });
  } catch (error) {
    throw error.code === 'ENOENT' ? error : new LatexError(await logError(`${base}.log`, bodyLine));
  }
  try {
    await runTool('dvisvgm', ['--no-fonts', '--exact-bbox', '--currentcolor', '-o', `${base}.svg`, `${base}.dvi`]);
  } catch (error) {
    throw error.code === 'ENOENT' ? error : new LatexError(`dvisvgm failed: ${error.stderr || error.message}`);
  }
  await fs.writeFile(`${base}.deps.json`, JSON.stringify(await projectInputs(`${base}.fls`, cwd, latexDir)));
  return fs.readFile(`${base}.svg`, 'utf8');
}

// A cached SVG is valid while every project file the compile read is unchanged.
async function readCache(base) {
  try {
    const deps = JSON.parse(await fs.readFile(`${base}.deps.json`, 'utf8'));
    for (const [file, fileHash] of deps) {
      if (hash(await fs.readFile(file)) !== fileHash) {
        return null;
      }
    }
    return await fs.readFile(`${base}.svg`, 'utf8');
  } catch {
    return null;
  }
}

// [path, content hash] of each file in latex/ that the compile read.
async function projectInputs(flsFile, cwd, latexDir) {
  const fls = await fs.readFile(flsFile, 'utf8');
  const root = path.resolve(latexDir) + path.sep;
  const files = [...fls.matchAll(/^INPUT (.+)$/gm)]
    .map(([, file]) => path.resolve(cwd, file.trim()))
    .filter((file) => file.startsWith(root));
  return Promise.all([...new Set(files)].map(async (file) => [file, hash(await fs.readFile(file))]));
}

function hash(content) {
  return createHash('sha256').update(content).digest('hex');
}

// A missing TeX distribution stops the build instead of becoming a slide error.
async function runTool(command, args, options) {
  try {
    return await run(command, args, options);
  } catch (error) {
    if (error.code === 'ENOENT') {
      error.message =
        'This deck uses <latex> blocks, which need a TeX distribution (TeX Live or MiKTeX) ' +
        `with \`latex\` and \`dvisvgm\` on PATH: ${error.message}`;
    }
    throw error;
  }
}

// "! Undefined control sequence." + "l.12 ..." -> "Undefined control sequence. (line 3)"
async function logError(logFile, bodyLine) {
  const log = await fs.readFile(logFile, 'utf8').catch(() => '');
  const message = log.match(/^! (.+)$/m)?.[1] ?? 'compilation failed (see the .log in node_modules/.cache/latex)';
  const line = Number(log.match(/^l\.(\d+)/m)?.[1]);
  return Number.isNaN(line) ? message : `${message} (line ${Math.max(1, line - bodyLine + 1)})`;
}

// dvisvgm uses the same ids (glyphs, clip paths) in every file; make them
// unique per figure so several figures can share a page.
function prefixIds(svg, key) {
  const prefix = `ltx${key}-`;
  return svg
    .slice(svg.indexOf('<svg'))
    .replace(/\bid='([^']+)'/g, `id='${prefix}$1'`)
    .replace(/href='#([^']+)'/g, `href='#${prefix}$1'`)
    .replace(/url\(#([^)]+)\)/g, `url(#${prefix}$1)`);
}

function figure(doc, block, svgSource, latexSource) {
  const wrapper = doc.createElement('span');
  wrapper.className = 'latex';
  // The source, for copy-latex.js (click the figure to copy it).
  wrapper.setAttribute('data-latex', latexSource);
  wrapper.innerHTML = svgSource;
  const svg = wrapper.querySelector('svg');

  const width = block.getAttribute('width');
  if (width) {
    wrapper.style.width = width;
    svg.setAttribute('width', '100%');
    svg.removeAttribute('height');
  } else {
    const scale = Number(block.getAttribute('scale')) || DEFAULT_SCALE;
    for (const dimension of ['width', 'height']) {
      const points = Number.parseFloat(svg.getAttribute(dimension));
      svg.setAttribute(dimension, `${((points * 4) / 3) * scale}px`);
    }
  }

  const alt = block.getAttribute('alt');
  if (alt) {
    wrapper.setAttribute('role', 'img');
    wrapper.setAttribute('aria-label', alt);
    svg.setAttribute('aria-hidden', 'true');
  }
  return wrapper;
}
