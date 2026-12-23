'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const TARGET_DIR = path.join(ROOT, 'resources', 'python-packages');
const MARKER_FILE = path.join(TARGET_DIR, '.bundle-manifest.json');

const PACKAGES = [
  'typst',
  'pypdf',
  'pymupdf',
  'python-docx',
  'latex2mathml',
  'mathml2omml',
  'xlsxwriter',
  'openpyxl',
  'matplotlib',
  'pillow',
];

function resolvePython() {
  const candidates = [
    { cmd: 'python3', prefixArgs: [] },
    { cmd: 'python', prefixArgs: [] },
    { cmd: 'py', prefixArgs: ['-3'] },
  ];
  for (const candidate of candidates) {
    try {
      const out = execFileSync(
        candidate.cmd,
        [
          ...candidate.prefixArgs,
          '-c',
          'import sys, pip, platform; print(f"{sys.executable}|{sys.version_info.major}.{sys.version_info.minor}|{platform.machine()}")',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
      ).trim();
      if (out) {
        return { ...candidate, info: out };
      }
    } catch {
      // Skip missing binaries, Windows Store alias stubs, or Python without pip.
    }
  }
  throw new Error(
    '[bundle-python] No working Python 3 with pip found (tried python3, python, py -3).'
  );
}

function main() {
  const force = process.argv.includes('--force');
  const desired = JSON.stringify(PACKAGES);

  if (!force && fs.existsSync(MARKER_FILE)) {
    try {
      const existing = fs.readFileSync(MARKER_FILE, 'utf8').trim();
      if (existing === desired) {
        console.log('[bundle-python] Packages already bundled in resources/python-packages');
        return;
      }
    } catch {
      // Re-install if marker unreadable.
    }
  }

  fs.rmSync(TARGET_DIR, { recursive: true, force: true });
  fs.mkdirSync(TARGET_DIR, { recursive: true });

  const py = resolvePython();
  console.log(`[bundle-python] Using Python (${py.info})`);
  console.log('[bundle-python] Installing document packages into resources/python-packages...');
  execFileSync(
    py.cmd,
    [
      ...py.prefixArgs,
      '-m',
      'pip',
      'install',
      '--quiet',
      '--disable-pip-version-check',
      '--upgrade',
      '--target',
      TARGET_DIR,
      ...PACKAGES,
    ],
    { stdio: 'inherit' }
  );

  // Patch mathml2omml 0.0.2 upstream bug where groupChrPr is closed with </m:groupChr>
  // instead of </m:groupChrPr>, which crashes Word/lxml on \\vec{x} and \\bar{x}.
  const mathml2ommlInit = path.join(TARGET_DIR, 'mathml2omml', '__init__.py');
  if (fs.existsSync(mathml2ommlInit)) {
    const raw = fs.readFileSync(mathml2ommlInit, 'utf8');
    const fixed = raw.replace(
      /(<m:groupChrPr>[\s\S]*?<m:pos m:val="(?:top|bot)"\/>'\s*\n\s*')<\/m:groupChr>(')/g,
      '$1</m:groupChrPr>$2'
    );
    if (fixed !== raw) {
      fs.writeFileSync(mathml2ommlInit, fixed, 'utf8');
      console.log('[bundle-python] Patched mathml2omml groupChrPr closing tag.');
    }
  }

  // Verify every module imports cleanly using PYTHONPATH alone.
  const verifyScript = [
    'import typst, pypdf, pymupdf, docx, latex2mathml, mathml2omml, xlsxwriter, openpyxl, matplotlib, PIL',
    'from docx.oxml import parse_xml',
    'omml = mathml2omml.convert(latex2mathml.converter.convert(r"\\vec{F} = m\\vec{a}"))',
    'parse_xml(omml.replace("<m:oMath>", "<m:oMath xmlns:m=\\"http://schemas.openxmlformats.org/officeDocument/2006/math\\">", 1))',
    'print("OK:", typst.__name__, docx.__name__, xlsxwriter.__name__, openpyxl.__name__)',
  ].join('; ');

  execFileSync(py.cmd, [...py.prefixArgs, '-c', verifyScript], {
    stdio: 'inherit',
    env: { ...process.env, PYTHONPATH: TARGET_DIR },
  });

  fs.writeFileSync(MARKER_FILE, `${desired}\n`, 'utf8');
  console.log('[bundle-python] Done.');
}

main();
