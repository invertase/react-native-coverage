#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

import { Command } from 'commander';

import { assertCoverage } from '../assert-coverage';
import type { CoverageConfig } from '../config';
import { loadCoverageConfig } from '../config';
import {
  EXIT_ERROR,
  EXIT_OK,
  EXIT_STRICT_EMPTY,
  StrictEmptyError,
} from '../exit-codes';
import {
  exportIosLcov,
  reportIosHtml,
  summarizeIos,
} from '../process-ios-native-coverage';
import {
  pullAndroidCoverageWithRetry,
  pullIosCoverage,
  resolveAndroidDeviceId,
  runJacocoTestReport,
} from '../pull-native-coverage';
import {
  pullAndroidJsCoverage,
  pullIosJsCoverage,
  reportJsCoverage,
} from '../js-coverage';
import { planShow } from '../show-coverage';
import type { ShowReportInput } from '../show-coverage';

export { EXIT_OK, EXIT_ERROR, EXIT_STRICT_EMPTY };

type RootOpts = {
  config?: string;
  strict?: boolean;
};

function applyStrictOverride(
  config: CoverageConfig,
  rootOpts: RootOpts
): CoverageConfig {
  if (rootOpts.strict === true) {
    config.strict = true;
  } else if (rootOpts.strict === false) {
    config.strict = false;
  }
  return config;
}

function readReportText(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      return null;
    }
    throw error;
  }
}

function showInputsFrom(
  opts: { lcov?: string; jacocoXml?: string },
  config: CoverageConfig
): ShowReportInput[] {
  if (opts.lcov !== undefined || opts.jacocoXml !== undefined) {
    const inputs: ShowReportInput[] = [];
    if (opts.lcov !== undefined) {
      inputs.push({
        kind: 'lcov',
        reportPath: opts.lcov,
        text: readReportText(opts.lcov),
        requested: true,
      });
    }
    if (opts.jacocoXml !== undefined) {
      inputs.push({
        kind: 'jacoco',
        reportPath: opts.jacocoXml,
        text: readReportText(opts.jacocoXml),
        requested: true,
      });
    }
    return inputs;
  }

  const lcovPath = config.assert.defaultLcovPath;
  const jacocoPath = config.assert.defaultJacocoXmlPath;
  return [
    {
      kind: 'lcov',
      reportPath: lcovPath,
      text: readReportText(path.resolve(process.cwd(), lcovPath)),
      requested: false,
    },
    {
      kind: 'jacoco',
      reportPath: jacocoPath,
      text: readReportText(path.resolve(process.cwd(), jacocoPath)),
      requested: false,
    },
  ];
}

function rootOptsFrom(cmd: Command): RootOpts {
  // Nested commands (android/ios/js): parent.parent is the program.
  // Top-level commands (assert, show): parent is the program.
  const parent = cmd.parent;
  if (parent?.parent) {
    return (parent.parent.opts() ?? {}) as RootOpts;
  }
  return (parent?.opts() ?? {}) as RootOpts;
}

function mapErrorToExit(error: unknown): number {
  // Exit 2 only for explicit empty/missing coverage-hit guards.
  // Tooling/config failures (e.g. missing app binary) stay exit 1.
  if (error instanceof StrictEmptyError) {
    return EXIT_STRICT_EMPTY;
  }
  return EXIT_ERROR;
}

async function main(): Promise<void> {
  const program = new Command();

  program
    .name('rn-coverage')
    .description(
      'Native coverage CLI for React Native (pull / export / report / summary / assert / show). Pattern C: dedicated test apps only.'
    )
    .option('-c, --config <path>', 'Path to react-native-coverage.config.js')
    .option('--strict', 'Fail with exit 2 when artifacts/hits are empty')
    .option('--no-strict', 'Warn instead of exit 2 on empty artifacts');

  program
    .command('android')
    .description('Android coverage commands')
    .addCommand(
      new Command('pull')
        .description('Pull .ec coverage from a connected device/emulator')
        .option('--device <id>', 'adb device serial')
        .option('--output <dir>', 'Local output directory')
        .option('--retries <n>', 'Retry count while waiting for .ec', '15')
        .action(async (opts, cmd) => {
          const rootOpts = rootOptsFrom(cmd);
          const config = applyStrictOverride(
            await loadCoverageConfig(process.cwd(), rootOpts.config),
            rootOpts
          );
          try {
            const deviceId = resolveAndroidDeviceId(opts.device);
            const pulled = await pullAndroidCoverageWithRetry(deviceId, {
              softFail: !config.strict,
              outputDir: opts.output,
              retries: Number(opts.retries) || 15,
              config,
            });
            if (!pulled && config.strict) {
              console.error(
                '[rn-coverage] Android coverage.ec missing (strict)'
              );
              process.exitCode = EXIT_STRICT_EMPTY;
            }
          } catch (error) {
            console.error(`[rn-coverage] ${(error as Error).message}`);
            process.exitCode = mapErrorToExit(error);
          }
        })
    )
    .addCommand(
      new Command('report')
        .description(
          'Run jacocoTestReport then assert Jacoco XML LINE hits (exit 2 if strict empty)'
        )
        .option('--android-dir <path>', 'Android project directory', 'android')
        .option('--jacoco-xml <path>', 'Jacoco XML path to assert after report')
        .action(async (opts, cmd) => {
          const rootOpts = rootOptsFrom(cmd);
          const config = applyStrictOverride(
            await loadCoverageConfig(process.cwd(), rootOpts.config),
            rootOpts
          );
          const result = runJacocoTestReport({
            androidDir: opts.androidDir,
            jacocoXml: opts.jacocoXml,
            config,
          });
          if (!result.ok) {
            process.exitCode = result.exitCode;
          }
        })
    );

  program
    .command('ios')
    .description('iOS coverage commands')
    .addCommand(
      new Command('pull')
        .description('Pull .profraw from a simulator app container')
        .requiredOption('--device <udid>', 'Simulator UDID')
        .option('--output <dir>', 'Local output directory')
        .action(async (opts, cmd) => {
          const rootOpts = rootOptsFrom(cmd);
          const config = applyStrictOverride(
            await loadCoverageConfig(process.cwd(), rootOpts.config),
            rootOpts
          );
          try {
            const pulled = pullIosCoverage(opts.device, {
              outputDir: opts.output,
              softFail: !config.strict,
              config,
            });
            if (pulled.length === 0 && config.strict) {
              process.exitCode = EXIT_STRICT_EMPTY;
            }
          } catch (error) {
            console.error(`[rn-coverage] ${(error as Error).message}`);
            process.exitCode = mapErrorToExit(error);
          }
        })
    )
    .addCommand(
      new Command('export')
        .description(
          'Merge profraw and export LCOV via llvm-cov (asserts path hits; exit 2 if strict empty)'
        )
        .requiredOption('--derived-data <path>', 'Xcode derived data path')
        .option('--configuration <name>', 'Xcode configuration', 'Debug')
        .option('--app-name <name>', 'App product name')
        .option('--output <path>', 'LCOV output path', 'coverage/ios/lcov.info')
        .option(
          '--arch <arch>',
          'llvm-cov -arch for universal binaries (default: auto-detect)'
        )
        .action(async (opts, cmd) => {
          const rootOpts = rootOptsFrom(cmd);
          const config = applyStrictOverride(
            await loadCoverageConfig(process.cwd(), rootOpts.config),
            rootOpts
          );
          try {
            await exportIosLcov({
              derivedData: opts.derivedData,
              configuration: opts.configuration,
              appName: opts.appName ?? config.app.iosProductName,
              output: opts.output,
              arch: opts.arch,
              config,
            });
          } catch (error) {
            console.error(`[rn-coverage] ${(error as Error).message}`);
            process.exitCode = mapErrorToExit(error);
          }
        })
    )
    .addCommand(
      new Command('report')
        .description('HTML report via llvm-cov show -format=html')
        .requiredOption('--derived-data <path>', 'Xcode derived data path')
        .option('--configuration <name>', 'Xcode configuration', 'Debug')
        .option('--app-name <name>', 'App product name')
        .option(
          '--profdata <path>',
          'Merged profdata path',
          'coverage/ios/profdata'
        )
        .option(
          '--output-dir <path>',
          'HTML output directory',
          'coverage/ios/html'
        )
        .option(
          '--arch <arch>',
          'llvm-cov -arch for universal binaries (default: auto-detect)'
        )
        .action(async (opts, cmd) => {
          const rootOpts = rootOptsFrom(cmd);
          const config = applyStrictOverride(
            await loadCoverageConfig(process.cwd(), rootOpts.config),
            rootOpts
          );
          try {
            reportIosHtml({
              derivedData: opts.derivedData,
              configuration: opts.configuration,
              appName: opts.appName,
              profdata: opts.profdata,
              outputDir: opts.outputDir,
              arch: opts.arch,
              config,
            });
          } catch (error) {
            console.error(`[rn-coverage] ${(error as Error).message}`);
            process.exitCode = mapErrorToExit(error);
          }
        })
    )
    .addCommand(
      new Command('summary')
        .description('Terminal summary via llvm-cov report')
        .requiredOption('--derived-data <path>', 'Xcode derived data path')
        .option('--configuration <name>', 'Xcode configuration', 'Debug')
        .option('--app-name <name>', 'App product name')
        .option(
          '--profdata <path>',
          'Merged profdata path',
          'coverage/ios/profdata'
        )
        .option(
          '--arch <arch>',
          'llvm-cov -arch for universal binaries (default: auto-detect)'
        )
        .action(async (opts, cmd) => {
          const rootOpts = rootOptsFrom(cmd);
          const config = applyStrictOverride(
            await loadCoverageConfig(process.cwd(), rootOpts.config),
            rootOpts
          );
          try {
            summarizeIos({
              derivedData: opts.derivedData,
              configuration: opts.configuration,
              appName: opts.appName,
              profdata: opts.profdata,
              arch: opts.arch,
              config,
            });
          } catch (error) {
            console.error(`[rn-coverage] ${(error as Error).message}`);
            process.exitCode = mapErrorToExit(error);
          }
        })
    );

  program
    .command('js')
    .description(
      'Istanbul/NYC TypeScript coverage (source-map remap after Metro e2e)'
    )
    .addCommand(
      new Command('pull')
        .description(
          'Pull coverage-final.json written by flush()/dumpJsCoverage'
        )
        .option('--platform <name>', 'android | ios', 'android')
        .option('--device <id>', 'adb serial or simulator UDID')
        .option('--output <dir>', 'Local output directory', 'coverage/js')
        .action(async (opts, cmd) => {
          const rootOpts = rootOptsFrom(cmd);
          const config = applyStrictOverride(
            await loadCoverageConfig(process.cwd(), rootOpts.config),
            rootOpts
          );
          try {
            if (opts.platform === 'android') {
              const deviceId = resolveAndroidDeviceId(opts.device);
              const pulled = pullAndroidJsCoverage(deviceId, {
                softFail: !config.strict,
                outputDir: opts.output,
                config,
              });
              if (!pulled && config.strict) {
                process.exitCode = EXIT_STRICT_EMPTY;
              }
            } else if (opts.platform === 'ios') {
              if (!opts.device) {
                console.error(
                  '[rn-coverage] js pull --platform ios requires --device <udid>'
                );
                process.exitCode = EXIT_ERROR;
                return;
              }
              const pulled = pullIosJsCoverage(opts.device, {
                softFail: !config.strict,
                outputDir: opts.output,
                config,
              });
              if (!pulled && config.strict) {
                process.exitCode = EXIT_STRICT_EMPTY;
              }
            } else {
              console.error(
                `[rn-coverage] js pull: --platform must be android|ios (got ${opts.platform})`
              );
              process.exitCode = EXIT_ERROR;
            }
          } catch (error) {
            console.error(`[rn-coverage] ${(error as Error).message}`);
            process.exitCode = mapErrorToExit(error);
          }
        })
    )
    .addCommand(
      new Command('report')
        .description(
          'NYC report from coverage-final.json (sourceMap remap → lcov.info)'
        )
        .requiredOption(
          '--input <path>',
          'coverage-final.json or directory of Istanbul JSON'
        )
        .option('--output <dir>', 'Report directory', 'coverage/js')
        .option('--cwd <path>', 'NYC cwd for include globs', process.cwd())
        .option('--nyc-config <path>', 'Path to nyc.config.js')
        .action(async (opts, cmd) => {
          const rootOpts = rootOptsFrom(cmd);
          const config = applyStrictOverride(
            await loadCoverageConfig(process.cwd(), rootOpts.config),
            rootOpts
          );
          try {
            const result = reportJsCoverage({
              input: opts.input,
              outputDir: opts.output,
              cwd: opts.cwd,
              nycConfig: opts.nycConfig,
              softFail: !config.strict,
            });
            if (!result.ok && config.strict) {
              process.exitCode = EXIT_STRICT_EMPTY;
            }
          } catch (error) {
            console.error(`[rn-coverage] ${(error as Error).message}`);
            process.exitCode = mapErrorToExit(error);
          }
        })
    );

  program
    .command('assert')
    .description(
      'Post-pipeline presence check (exit 2 on empty/missing expected hits)'
    )
    .option('--platform <name>', 'ios | android | all (default: all)', 'all')
    .option('--lcov <path>', 'LCOV file to assert non-empty expected hits')
    .option('--jacoco-xml <path>', 'Jacoco XML to assert non-empty LINE hits')
    .action(async (opts, cmd) => {
      const rootOpts = rootOptsFrom(cmd);
      const config = applyStrictOverride(
        await loadCoverageConfig(process.cwd(), rootOpts.config),
        rootOpts
      );

      if (!['ios', 'android', 'all'].includes(opts.platform)) {
        console.error(
          `[rn-coverage] assert: --platform must be ios|android|all (got ${opts.platform})`
        );
        process.exitCode = EXIT_ERROR;
        return;
      }

      const result = assertCoverage({
        platform: opts.platform,
        lcov: opts.lcov,
        jacocoXml: opts.jacocoXml,
        strict: config.strict,
        config,
      });

      if (result.code === EXIT_OK) {
        for (const line of result.message.split('\n')) {
          console.log(`[rn-coverage] assert: ${line}`);
        }
        console.log('[rn-coverage] assert: ok');
        return;
      }

      for (const line of result.message.split('\n')) {
        if (config.strict) {
          console.error(`[rn-coverage] assert: ${line}`);
        } else {
          console.warn(`[rn-coverage] assert: ${line}`);
        }
      }
      if (result.code === EXIT_STRICT_EMPTY) {
        console.error(
          '[rn-coverage] assert: FAIL empty or missing native coverage (exit 2)'
        );
      }
      process.exitCode = result.code;
    });

  program
    .command('show')
    .description('Print missed lines from existing LCOV and JaCoCo reports')
    .option('--lcov <path>', 'LCOV file to read')
    .option('--jacoco-xml <path>', 'JaCoCo XML file to read')
    .option(
      '--file <substring>',
      'Print files whose path contains this substring (repeatable)',
      (value: string, previous: string[]) => previous.concat(value),
      [] as string[]
    )
    .action(async (opts, cmd) => {
      const rootOpts = rootOptsFrom(cmd);
      const config = applyStrictOverride(
        await loadCoverageConfig(process.cwd(), rootOpts.config),
        rootOpts
      );
      try {
        const result = planShow(showInputsFrom(opts, config), {
          strict: config.strict,
          fileFilters: Array.isArray(opts.file) ? opts.file : [],
        });
        if (result.stdout.length > 0) {
          process.stdout.write(result.stdout);
        }
        const writeWarning =
          result.code === EXIT_OK ? console.warn : console.error;
        for (const warning of result.warnings) {
          writeWarning(`[rn-coverage] show: ${warning}`);
        }
        if (result.code !== EXIT_OK) {
          process.exitCode = result.code;
        }
      } catch (error) {
        console.error(`[rn-coverage] ${(error as Error).message}`);
        process.exitCode = mapErrorToExit(error);
      }
    });

  await program.parseAsync(process.argv);
}

main().catch((error: unknown) => {
  console.error(`[rn-coverage] ${(error as Error).message}`);
  process.exitCode = EXIT_ERROR;
});
