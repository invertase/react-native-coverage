import { EXIT_OK, EXIT_STRICT_EMPTY } from '../exit-codes';
import {
  formatShowReport,
  parseJacocoShow,
  parseLcovShow,
  planShow,
} from '../node';
import type { ShowPlanOptions, ShowReportInput } from '../node';

function block(rows: string[]): string {
  return `${rows.join('\n')}\n`;
}

function plan(
  inputs: ShowReportInput[],
  options: Partial<ShowPlanOptions> = {}
) {
  return planShow(inputs, {
    strict: options.strict ?? true,
    fileFilters: options.fileFilters ?? [],
  });
}

describe('parseLcovShow', () => {
  it('omits covered lines, prints the file, and leaves partial empty', () => {
    expect(
      parseLcovShow(
        ['  SF:src/A.kt', '  DA:1,0', 'DA:2,3', 'end_of_record', ''].join('\n')
      )
    ).toEqual([{ path: 'src/A.kt', missed: [1], partial: [] }]);
  });

  it('sorts files and line numbers', () => {
    const text = [
      'SF:src/b.kt',
      'DA:3,0',
      'DA:1,0',
      'end_of_record',
      'SF:src/a.kt',
      'DA:8,0',
      'end_of_record',
      '',
    ].join('\n');
    expect(parseLcovShow(text)).toEqual([
      { path: 'src/a.kt', missed: [8], partial: [] },
      { path: 'src/b.kt', missed: [1, 3], partial: [] },
    ]);
  });

  it('sums hits when a line number repeats and ignores the checksum', () => {
    expect(
      parseLcovShow('SF:a.kt\nDA:5,0\nDA:5,0,abc\nend_of_record\n')
    ).toEqual([{ path: 'a.kt', missed: [5], partial: [] }]);
    expect(
      parseLcovShow('SF:a.kt\nDA:8,0,999\nDA:8,1,zz\nend_of_record\n')
    ).toEqual([{ path: 'a.kt', missed: [], partial: [] }]);
  });

  it('merges the same SF path across records', () => {
    const text = [
      'SF:a.kt',
      'DA:1,0',
      'end_of_record',
      'SF:a.kt',
      'DA:1,1',
      'DA:2,0',
      'end_of_record',
      '',
    ].join('\n');
    expect(parseLcovShow(text)).toEqual([
      { path: 'a.kt', missed: [2], partial: [] },
    ]);
  });

  it('does not treat BRDA or FNDA as missed lines', () => {
    const text = [
      'TN:test',
      'SF:a.kt',
      'FN:1,foo',
      'FNF:1',
      'FNH:0',
      'FNDA:0,foo',
      'DA:1,1',
      'BRDA:10,0,0,0',
      'BRF:1',
      'BRH:0',
      'LH:1',
      'LF:1',
      'end_of_record',
      '',
    ].join('\n');
    expect(parseLcovShow(text)).toEqual([
      { path: 'a.kt', missed: [], partial: [] },
    ]);
  });

  it('treats whitespace and records with no SF as an empty report', () => {
    expect(parseLcovShow(' \n\t\n')).toEqual([]);
    expect(parseLcovShow('TN:test\nLF:0\nLH:0\nend_of_record\n')).toEqual([]);
  });

  it('throws on unrecognized text and on a bad DA record', () => {
    expect(() => parseLcovShow('not lcov\n')).toThrow(/Invalid LCOV/);
    expect(() => parseLcovShow('SF:a.kt\nDA:1\nend_of_record\n')).toThrow(
      /invalid DA record/
    );
    expect(() => parseLcovShow('SF:a.kt\nDA:1,0,\nend_of_record\n')).toThrow(
      /invalid DA record/
    );
    expect(() => parseLcovShow('DA:1,0\n')).toThrow(/DA record before SF/);
  });
});

describe('parseJacocoShow', () => {
  it('classifies missed, partial, and covered lines and keeps the package name', () => {
    const xml = [
      '<report name="app">',
      '  <package name="com/example/lib">',
      '    <sourcefile name="Foo.kt">',
      '      <line ci="0" mb="1" nr="4" cb="0" mi="2"/>',
      '      <line nr="7" mi="0" ci="0" />',
      '      <line nr="18" mi="1" ci="4"></line>',
      '      <line nr="2" mi="0" ci="8"/>',
      '    </sourcefile>',
      '  </package>',
      '</report>',
    ].join('\n');
    expect(parseJacocoShow(xml)).toEqual([
      {
        path: 'com/example/lib/Foo.kt',
        missed: [4, 7],
        partial: [18],
      },
    ]);
  });

  it('does not rewrite dotted package names and still prints a sourcefile with no lines', () => {
    const xml = [
      '<report>',
      '  <package name="com.example.lib">',
      '    <class name="com/example/lib/Foo" sourcefilename="Foo.kt"/>',
      '    <sourcefile name="Empty.kt"/>',
      '    <sourcefile name="Zed.kt"></sourcefile>',
      '  </package>',
      '</report>',
    ].join('\n');
    expect(parseJacocoShow(xml)).toEqual([
      { path: 'com.example.lib/Empty.kt', missed: [], partial: [] },
      { path: 'com.example.lib/Zed.kt', missed: [], partial: [] },
    ]);
  });

  it('sums mi and ci when the same nr appears twice', () => {
    const xml = [
      '<report>',
      '  <package name="p">',
      '    <sourcefile name="A.kt">',
      '      <line nr="3" mi="0" ci="0"/>',
      '      <line nr="3" mi="0" ci="2"/>',
      '      <line nr="4" mi="1" ci="0"/>',
      '      <line nr="4" mi="0" ci="0"/>',
      '    </sourcefile>',
      '    <sourcefile name="A.kt">',
      '      <line nr="4" mi="0" ci="0"/>',
      '    </sourcefile>',
      '  </package>',
      '</report>',
    ].join('\n');
    expect(parseJacocoShow(xml)).toEqual([
      { path: 'p/A.kt', missed: [4], partial: [] },
    ]);
  });

  it('treats a report with no sourcefile elements as empty', () => {
    expect(
      parseJacocoShow(
        '<report name="app"><package name="com.example.lib"><class name="Foo" sourcefilename="Foo.java"/></package></report>'
      )
    ).toEqual([]);
    expect(parseJacocoShow('<report/>')).toEqual([]);
  });

  it('throws when the document is not JaCoCo or a line is invalid', () => {
    expect(() => parseJacocoShow(' \n')).toThrow(/missing <report>/);
    expect(() => parseJacocoShow('<html></html>')).toThrow(/missing <report>/);
    expect(() =>
      parseJacocoShow('<report><sourcefile name="A.kt"/></report>')
    ).toThrow(/not inside a package/);
    expect(() =>
      parseJacocoShow(
        '<report><package name="p"><sourcefile name="A.kt"><line nr="1"/></sourcefile></package></report>'
      )
    ).toThrow(/must be a non-negative integer/);
  });
});

describe('formatShowReport', () => {
  it('compacts unsorted line numbers and always prints partial none for LCOV', () => {
    expect(
      formatShowReport([
        {
          kind: 'lcov',
          reportPath: 'cov.info',
          files: [
            { path: 'b.kt', missed: [20, 15, 12, 13, 14], partial: [99] },
            { path: 'a.kt', missed: [4, 1, 2], partial: [] },
          ],
        },
      ])
    ).toBe(
      block([
        '# lcov cov.info',
        'a.kt',
        '  missed: 1-2, 4',
        '  partial: none',
        'b.kt',
        '  missed: 12-15, 20',
        '  partial: none',
      ])
    );
  });

  it('prints a header and no file blocks when the file list is empty', () => {
    expect(
      formatShowReport([
        { kind: 'jacoco', reportPath: 'report.xml', files: [] },
      ])
    ).toBe('# jacoco report.xml\n');
  });

  it('separates sections with one blank line and a single trailing newline', () => {
    const stdout = formatShowReport([
      {
        kind: 'lcov',
        reportPath: 'a.info',
        files: [{ path: 'src/A.kt', missed: [1], partial: [] }],
      },
      {
        kind: 'jacoco',
        reportPath: 'b.xml',
        files: [
          {
            path: 'com/example/lib/B.kt',
            missed: [],
            partial: [2],
          },
        ],
      },
    ]);
    expect(stdout).toBe(
      block([
        '# lcov a.info',
        'src/A.kt',
        '  missed: 1',
        '  partial: none',
        '',
        '# jacoco b.xml',
        'com/example/lib/B.kt',
        '  missed: none',
        '  partial: 2',
      ])
    );
    expect(stdout.endsWith('\n\n')).toBe(false);
  });
});

describe('planShow', () => {
  const missedLcov = [
    'SF:src/b.kt',
    'DA:20,0',
    'DA:15,0',
    'DA:12,0',
    'DA:13,0',
    'DA:14,0',
    'DA:1,4',
    'BRDA:99,0,0,0',
    'FNDA:0,missedFunc',
    'end_of_record',
    'SF:src/a.kt',
    'DA:4,0',
    'DA:1,0',
    'DA:2,0',
    'DA:3,9',
    'end_of_record',
    'SF:src/covered.kt',
    'DA:1,1',
    'end_of_record',
    'SF:src/NotInPackages.ts',
    'DA:2,0',
    'end_of_record',
    '',
  ].join('\n');

  const jacocoXml = [
    '<?xml version="1.0"?>',
    '<report name="app">',
    '  <package name="com/example/lib">',
    '    <sourcefile name="Empty.kt"/>',
    '    <sourcefile name="Foo.kt">',
    '      <line ci="0" nr="4" mi="2" mb="0" cb="0"/>',
    '      <line nr="9" mi="0" ci="0"/>',
    '      <line nr="10" mi="1" ci="0"/>',
    '      <line nr="11" mi="3" ci="0"/>',
    '      <line nr="18" mi="1" ci="4"/>',
    '      <line nr="2" mi="0" ci="8"/>',
    '    </sourcefile>',
    '  </package>',
    '  <package name="com.example.dotted">',
    '    <sourcefile name="Bar.kt">',
    '      <line nr="1" mi="0" ci="1"/>',
    '    </sourcefile>',
    '  </package>',
    '</report>',
  ].join('\n');

  it('prints missed lines as success, including a fully covered file', () => {
    const result = plan(
      [
        {
          kind: 'lcov',
          reportPath: 'coverage/ios/lcov.info',
          text: missedLcov,
          requested: true,
        },
      ],
      { strict: true }
    );
    expect(result.code).toBe(EXIT_OK);
    expect(result.warnings).toEqual([]);
    expect(result.stdout).toBe(
      block([
        '# lcov coverage/ios/lcov.info',
        'src/NotInPackages.ts',
        '  missed: 2',
        '  partial: none',
        'src/a.kt',
        '  missed: 1-2, 4',
        '  partial: none',
        'src/b.kt',
        '  missed: 12-15, 20',
        '  partial: none',
        'src/covered.kt',
        '  missed: none',
        '  partial: none',
      ])
    );
    expect(result.stdout).not.toContain('99');
    expect(result.stdout).not.toContain('\n\n');
  });

  it('prints jacoco missed and partial lines and keeps dots in the package name', () => {
    const result = plan([
      {
        kind: 'jacoco',
        reportPath: 'app.xml',
        text: jacocoXml,
        requested: true,
      },
    ]);
    expect(result.code).toBe(EXIT_OK);
    expect(result.stdout).toBe(
      block([
        '# jacoco app.xml',
        'com.example.dotted/Bar.kt',
        '  missed: none',
        '  partial: none',
        'com/example/lib/Empty.kt',
        '  missed: none',
        '  partial: none',
        'com/example/lib/Foo.kt',
        '  missed: 4, 9-11',
        '  partial: 18',
      ])
    );
  });

  it('prints lcov then jacoco with one blank line between sections', () => {
    const result = plan([
      {
        kind: 'lcov',
        reportPath: 'a.info',
        text: 'SF:src/A.kt\nDA:1,0\nend_of_record\n',
        requested: true,
      },
      {
        kind: 'jacoco',
        reportPath: 'b.xml',
        text: '<report><package name="com/example/lib"><sourcefile name="B.kt"><line nr="2" mi="1" ci="1"/></sourcefile></package></report>',
        requested: true,
      },
    ]);
    expect(result.code).toBe(EXIT_OK);
    expect(result.stdout).toBe(
      block([
        '# lcov a.info',
        'src/A.kt',
        '  missed: 1',
        '  partial: none',
        '',
        '# jacoco b.xml',
        'com/example/lib/B.kt',
        '  missed: none',
        '  partial: 2',
      ])
    );
  });

  it('filters by substring OR and still shows paths assert would skip', () => {
    const input: ShowReportInput = {
      kind: 'lcov',
      reportPath: 'cov.info',
      text: [
        'SF:src/NotInPackages.ts',
        'DA:2,0',
        'end_of_record',
        'SF:packages/covered.ts',
        'DA:1,1',
        'end_of_record',
        'SF:src/other.ts',
        'DA:4,0',
        'end_of_record',
        '',
      ].join('\n'),
      requested: true,
    };
    const all = plan([input], { fileFilters: [] });
    expect(all.stdout).toContain('src/NotInPackages.ts');
    expect(all.stdout).toContain('packages/covered.ts');
    expect(all.stdout).toContain('src/other.ts');

    const packagesOnly = plan([input], { fileFilters: ['packages/'] });
    expect(packagesOnly.code).toBe(EXIT_OK);
    expect(packagesOnly.stdout).toContain('packages/covered.ts');
    expect(packagesOnly.stdout).not.toContain('src/');

    const matched = plan([input], {
      fileFilters: ['NotInPackages', 'other.ts'],
    });
    expect(matched.stdout).toContain('src/NotInPackages.ts');
    expect(matched.stdout).toContain('src/other.ts');
    expect(matched.stdout).not.toContain('packages/covered.ts');
  });

  it('returns 0 with a header and no file blocks when nothing matches the filter', () => {
    const result = plan(
      [
        {
          kind: 'lcov',
          reportPath: 'cov.info',
          text: missedLcov,
          requested: true,
        },
      ],
      { strict: true, fileFilters: ['does-not-match'] }
    );
    expect(result.code).toBe(EXIT_OK);
    expect(result.warnings).toEqual([]);
    expect(result.stdout).toBe('# lcov cov.info\n');
  });

  it('returns 2 when a requested report is missing and 0 with a warning when not strict', () => {
    const inputs: ShowReportInput[] = [
      {
        kind: 'lcov',
        reportPath: 'missing.info',
        text: null,
        requested: true,
      },
    ];
    const strict = plan(inputs, { strict: true });
    expect(strict.code).toBe(EXIT_STRICT_EMPTY);
    expect(strict.stdout).toBe('');
    expect(strict.warnings).toEqual(['LCOV report missing: missing.info']);

    const soft = plan(inputs, { strict: false });
    expect(soft.code).toBe(EXIT_OK);
    expect(soft.warnings).toEqual(['LCOV report missing: missing.info']);
  });

  it('returns 2 for an existing report with no source files and 0 when not strict', () => {
    const inputs: ShowReportInput[] = [
      {
        kind: 'lcov',
        reportPath: 'empty.info',
        text: ' \n',
        requested: true,
      },
    ];
    expect(plan(inputs, { strict: true }).code).toBe(EXIT_STRICT_EMPTY);
    expect(plan(inputs, { strict: true }).warnings).toEqual([
      'LCOV report has no source files: empty.info',
    ]);
    const soft = plan(inputs, { strict: false });
    expect(soft.code).toBe(EXIT_OK);
    expect(soft.warnings).toEqual([
      'LCOV report has no source files: empty.info',
    ]);

    const jacoco = plan([
      {
        kind: 'jacoco',
        reportPath: 'empty.xml',
        text: '<report/>',
        requested: true,
      },
    ]);
    expect(jacoco.code).toBe(EXIT_STRICT_EMPTY);
    expect(jacoco.warnings).toEqual([
      'JaCoCo XML report has no source files: empty.xml',
    ]);
  });

  it('treats both missing defaults as empty and skips one missing default', () => {
    const bothMissing = plan(
      [
        {
          kind: 'lcov',
          reportPath: 'coverage/ios/lcov.info',
          text: null,
          requested: false,
        },
        {
          kind: 'jacoco',
          reportPath: 'jacoco.xml',
          text: null,
          requested: false,
        },
      ],
      { strict: true }
    );
    expect(bothMissing.code).toBe(EXIT_STRICT_EMPTY);
    expect(bothMissing.stdout).toBe('');
    expect(bothMissing.warnings).toEqual([
      'LCOV report missing: coverage/ios/lcov.info',
      'JaCoCo XML report missing: jacoco.xml',
    ]);
    expect(
      plan(
        [
          {
            kind: 'lcov',
            reportPath: 'coverage/ios/lcov.info',
            text: null,
            requested: false,
          },
          {
            kind: 'jacoco',
            reportPath: 'jacoco.xml',
            text: null,
            requested: false,
          },
        ],
        { strict: false }
      ).code
    ).toBe(EXIT_OK);

    const onePresent = plan([
      {
        kind: 'lcov',
        reportPath: 'coverage/ios/lcov.info',
        text: 'SF:src/A.kt\nDA:1,0\nend_of_record\n',
        requested: false,
      },
      {
        kind: 'jacoco',
        reportPath: 'jacoco.xml',
        text: null,
        requested: false,
      },
    ]);
    expect(onePresent.code).toBe(EXIT_OK);
    expect(onePresent.warnings).toEqual([]);
    expect(onePresent.stdout).toBe(
      block([
        '# lcov coverage/ios/lcov.info',
        'src/A.kt',
        '  missed: 1',
        '  partial: none',
      ])
    );
    expect(onePresent.stdout).not.toContain('# jacoco');
  });

  it('still prints a report that has source files when the other default is empty', () => {
    const result = plan([
      {
        kind: 'lcov',
        reportPath: 'coverage/ios/lcov.info',
        text: 'SF:src/A.kt\nDA:3,0\nDA:1,0\nend_of_record\n',
        requested: false,
      },
      {
        kind: 'jacoco',
        reportPath: 'jacoco.xml',
        text: '<report></report>',
        requested: false,
      },
    ]);
    expect(result.code).toBe(EXIT_STRICT_EMPTY);
    expect(result.warnings).toEqual([
      'JaCoCo XML report has no source files: jacoco.xml',
    ]);
    expect(result.stdout).toBe(
      block([
        '# lcov coverage/ios/lcov.info',
        'src/A.kt',
        '  missed: 1, 3',
        '  partial: none',
      ])
    );
  });

  it('prints the parsed section when another requested report is missing', () => {
    const result = plan([
      {
        kind: 'lcov',
        reportPath: 'has.info',
        text: 'SF:src/A.kt\nDA:1,0\nend_of_record\n',
        requested: true,
      },
      {
        kind: 'jacoco',
        reportPath: 'missing.xml',
        text: null,
        requested: true,
      },
    ]);
    expect(result.code).toBe(EXIT_STRICT_EMPTY);
    expect(result.stdout).toContain('# lcov has.info');
    expect(result.stdout).not.toContain('# jacoco');
    expect(result.warnings).toEqual(['JaCoCo XML report missing: missing.xml']);
  });

  it('throws when one report is not JaCoCo even if the other is empty', () => {
    expect(() =>
      plan([
        {
          kind: 'lcov',
          reportPath: 'empty.info',
          text: '\n',
          requested: true,
        },
        {
          kind: 'jacoco',
          reportPath: 'nope.xml',
          text: 'not xml',
          requested: true,
        },
      ])
    ).toThrow(/Invalid JaCoCo XML/);
  });
});
