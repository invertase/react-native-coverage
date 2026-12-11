/**
 * Read-only missed-line report for LCOV and JaCoCo XML.
 * Parsers take text and return structure. The CLI reads files and calls planShow.
 */
import { EXIT_OK, EXIT_STRICT_EMPTY } from './exit-codes';

export type ShowFile = {
  path: string;
  missed: number[];
  partial: number[];
};

export type ShowReportInput = {
  kind: 'lcov' | 'jacoco';
  reportPath: string;
  /** `null` when the file does not exist (ENOENT). */
  text: string | null;
  /** True when the path came from a flag. False for config defaults. */
  requested: boolean;
};

export type ShowPlanOptions = {
  strict: boolean;
  fileFilters: string[];
};

export type ShowPlan = {
  code: number;
  stdout: string;
  warnings: string[];
};

export type ShowSection = {
  kind: 'lcov' | 'jacoco';
  reportPath: string;
  files: ShowFile[];
};

const LCOV_PREFIXES = [
  'TN:',
  'SF:',
  'FN:',
  'FNF:',
  'FNH:',
  'FNDA:',
  'DA:',
  'BRDA:',
  'BRF:',
  'BRH:',
  'LH:',
  'LF:',
] as const;

const DA_RECORD = /^DA:(\d+),(\d+)(?:,([^,\s]+))?$/;

function comparePathStrings(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function isRecognizedLcovLine(line: string): boolean {
  if (line === 'end_of_record') {
    return true;
  }
  return LCOV_PREFIXES.some((prefix) => line.startsWith(prefix));
}

/**
 * Parse LCOV text into one entry per SF: path.
 * Hits on a repeated line number are summed. Partial is always empty.
 * An empty array is an empty report (no SF: records), not a parse failure.
 */
export function parseLcovShow(text: string): ShowFile[] {
  const lineHitsByFile = new Map<string, Map<number, number>>();
  let currentPath: string | null = null;

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (line === '') {
      continue;
    }
    if (!isRecognizedLcovLine(line)) {
      throw new Error(
        `Invalid LCOV: unrecognized line: ${JSON.stringify(line)}`
      );
    }
    if (line.startsWith('SF:')) {
      currentPath = line.slice('SF:'.length);
      if (!lineHitsByFile.has(currentPath)) {
        lineHitsByFile.set(currentPath, new Map());
      }
      continue;
    }
    if (line === 'end_of_record') {
      currentPath = null;
      continue;
    }
    if (!line.startsWith('DA:')) {
      continue;
    }

    const match = DA_RECORD.exec(line);
    if (!match) {
      throw new Error(
        `Invalid LCOV: invalid DA record: ${JSON.stringify(line)}`
      );
    }
    if (currentPath == null) {
      throw new Error('Invalid LCOV: DA record before SF');
    }
    const hitsForFile = lineHitsByFile.get(currentPath);
    if (hitsForFile == null) {
      throw new Error('Invalid LCOV: DA record before SF');
    }
    const lineNo = Number(match[1]);
    const hits = Number(match[2]);
    hitsForFile.set(lineNo, (hitsForFile.get(lineNo) ?? 0) + hits);
  }

  const files: ShowFile[] = [];
  for (const [filePath, lineHits] of lineHitsByFile) {
    const missed: number[] = [];
    for (const [lineNo, hits] of lineHits) {
      if (hits === 0) {
        missed.push(lineNo);
      }
    }
    missed.sort((a, b) => a - b);
    files.push({ path: filePath, missed, partial: [] });
  }
  files.sort((a, b) => comparePathStrings(a.path, b.path));
  return files;
}

type XmlElement = {
  attrs: string;
  body: string;
};

function matchXmlElements(text: string, tagName: string): XmlElement[] {
  const re = new RegExp(`<${tagName}\\b([^>]*?)(\\/?>)`, 'g');
  const elements: XmlElement[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const attrs = match[1] ?? '';
    const closer = match[2] ?? '>';
    if (closer === '/>') {
      elements.push({ attrs, body: '' });
      continue;
    }
    const closeTag = `</${tagName}>`;
    const closeAt = text.indexOf(closeTag, re.lastIndex);
    if (closeAt === -1) {
      throw new Error(`Invalid JaCoCo XML: unclosed ${tagName}`);
    }
    elements.push({
      attrs,
      body: text.slice(re.lastIndex, closeAt),
    });
    re.lastIndex = closeAt + closeTag.length;
  }
  return elements;
}

function readAttr(attrs: string, name: string): string | null {
  const match = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs);
  return match?.[1] ?? null;
}

function readRequiredInt(attrs: string, name: string): number {
  const raw = readAttr(attrs, name);
  if (raw == null || !/^\d+$/.test(raw)) {
    throw new Error(
      `Invalid JaCoCo XML: <line> ${name} must be a non-negative integer`
    );
  }
  return Number(raw);
}

/**
 * Parse JaCoCo XML into one entry per package/sourcefile.
 * `mi` and `ci` are summed when `nr` repeats, then classified.
 * An empty array means a `<report>` with no `<sourcefile>` elements.
 */
export function parseJacocoShow(text: string): ShowFile[] {
  if (!/<report(?:\s|>|\/)/.test(text)) {
    throw new Error('Invalid JaCoCo XML: missing <report> element');
  }

  const countsByFile = new Map<
    string,
    Map<number, { mi: number; ci: number }>
  >();
  let parsedSourcefiles = 0;

  for (const pkg of matchXmlElements(text, 'package')) {
    const packageName = readAttr(pkg.attrs, 'name');
    if (packageName == null) {
      throw new Error('Invalid JaCoCo XML: package is missing name');
    }
    for (const source of matchXmlElements(pkg.body, 'sourcefile')) {
      const sourceName = readAttr(source.attrs, 'name');
      if (sourceName == null) {
        throw new Error('Invalid JaCoCo XML: sourcefile is missing name');
      }
      parsedSourcefiles += 1;
      const fileId = `${packageName}/${sourceName}`;
      let counts = countsByFile.get(fileId);
      if (counts == null) {
        counts = new Map();
        countsByFile.set(fileId, counts);
      }
      for (const line of matchXmlElements(source.body, 'line')) {
        const nr = readRequiredInt(line.attrs, 'nr');
        const mi = readRequiredInt(line.attrs, 'mi');
        const ci = readRequiredInt(line.attrs, 'ci');
        const previous = counts.get(nr) ?? { mi: 0, ci: 0 };
        counts.set(nr, { mi: previous.mi + mi, ci: previous.ci + ci });
      }
    }
  }

  const declaredSourcefiles = text.match(/<sourcefile\b/g)?.length ?? 0;
  if (declaredSourcefiles !== parsedSourcefiles) {
    throw new Error('Invalid JaCoCo XML: sourcefile is not inside a package');
  }

  const files: ShowFile[] = [];
  for (const [filePath, counts] of countsByFile) {
    const missed: number[] = [];
    const partial: number[] = [];
    for (const [nr, { mi, ci }] of counts) {
      if (ci === 0) {
        missed.push(nr);
      } else if (mi > 0) {
        partial.push(nr);
      }
    }
    missed.sort((a, b) => a - b);
    partial.sort((a, b) => a - b);
    files.push({ path: filePath, missed, partial });
  }
  files.sort((a, b) => comparePathStrings(a.path, b.path));
  return files;
}

function formatLineNumbers(lines: number[]): string {
  if (lines.length === 0) {
    return 'none';
  }
  const sorted = [...new Set(lines)].sort((a, b) => a - b);
  const first = sorted[0];
  if (first === undefined) {
    return 'none';
  }
  const parts: string[] = [];
  let rangeStart = first;
  let previous = first;
  for (let index = 1; index < sorted.length; index += 1) {
    const line = sorted[index];
    if (line === undefined) {
      continue;
    }
    if (line === previous + 1) {
      previous = line;
      continue;
    }
    parts.push(
      rangeStart === previous ? `${rangeStart}` : `${rangeStart}-${previous}`
    );
    rangeStart = line;
    previous = line;
  }
  parts.push(
    rangeStart === previous ? `${rangeStart}` : `${rangeStart}-${previous}`
  );
  return parts.join(', ');
}

/** Render show sections. LCOV partial lines are always `none`. */
export function formatShowReport(sections: ShowSection[]): string {
  if (sections.length === 0) {
    return '';
  }
  const rendered = sections.map((section) => {
    const lines = [`# ${section.kind} ${section.reportPath}`];
    const files = [...section.files].sort((a, b) =>
      comparePathStrings(a.path, b.path)
    );
    for (const file of files) {
      const partial = section.kind === 'lcov' ? [] : file.partial;
      lines.push(file.path);
      lines.push(`  missed: ${formatLineNumbers(file.missed)}`);
      lines.push(`  partial: ${formatLineNumbers(partial)}`);
    }
    return lines.join('\n');
  });
  return `${rendered.join('\n\n')}\n`;
}

function reportKindLabel(kind: 'lcov' | 'jacoco'): string {
  return kind === 'lcov' ? 'LCOV' : 'JaCoCo XML';
}

function filterShowFiles(files: ShowFile[], filters: string[]): ShowFile[] {
  if (filters.length === 0) {
    return files;
  }
  return files.filter((file) =>
    filters.some((filter) => file.path.includes(filter))
  );
}

/**
 * Decide stdout, warnings, and the 0 vs 2 exit code from already-read reports.
 * Parse failures throw. Missing and empty reports are warnings plus code 2 when strict.
 */
export function planShow(
  inputs: ShowReportInput[],
  options: ShowPlanOptions
): ShowPlan {
  const parsed = inputs.map((input) => {
    if (input.text === null) {
      return { input, files: null as ShowFile[] | null };
    }
    const files =
      input.kind === 'lcov'
        ? parseLcovShow(input.text)
        : parseJacocoShow(input.text);
    return { input, files };
  });

  const anyRequested = inputs.some((input) => input.requested);
  const allMissing =
    parsed.length > 0 && parsed.every((entry) => entry.files === null);

  const warnings: string[] = [];
  const sections: ShowSection[] = [];

  for (const entry of parsed) {
    const label = reportKindLabel(entry.input.kind);
    if (entry.files === null) {
      const countsAsMissing =
        entry.input.requested || (!anyRequested && allMissing);
      if (countsAsMissing) {
        warnings.push(`${label} report missing: ${entry.input.reportPath}`);
      }
      continue;
    }
    if (entry.files.length === 0) {
      warnings.push(
        `${label} report has no source files: ${entry.input.reportPath}`
      );
      continue;
    }
    sections.push({
      kind: entry.input.kind,
      reportPath: entry.input.reportPath,
      files: filterShowFiles(entry.files, options.fileFilters),
    });
  }

  return {
    code: warnings.length > 0 && options.strict ? EXIT_STRICT_EMPTY : EXIT_OK,
    stdout: formatShowReport(sections),
    warnings,
  };
}
